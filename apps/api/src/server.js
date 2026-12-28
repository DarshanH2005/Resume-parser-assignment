import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { ResumeError } from './errors.js';
import { createJobStore, jobIdPattern } from './jobs.js';
import { createQueue, publishJob } from './queue.js';

const maxFileSize = 10 * 1024 * 1024;
const formats = new Set(['.pdf', '.docx']);
const upload = multer({ limits: { fileSize: maxFileSize + 1, files: 1, fields: 0 } });

function requireUploadToken(request, response, next) {
  response.set('Cache-Control', 'no-store');
  const token = request.get('X-Resume-Token');
  if (!token || token.length < 32) {
    return next(new ResumeError(400, 'Provide an upload token of at least 32 characters.'));
  }
  response.locals.uploadToken = token;
  next();
}

export function createApp({ store, queue = createQueue() }) {
  const app = express();

  app.get('/api/health', (_request, response) => response.json({ status: 'ok' }));
  app.get('/api/activity', async (_request, response) => {
    response.set('Cache-Control', 'no-store').json(await store.activity());
  });
  app.use('/api/resumes', requireUploadToken);

  app.post('/api/resumes', (request, _response, next) => {
    if (!request.is('multipart/form-data')) {
      return next(new ResumeError(400, 'Upload a resume using multipart form data.'));
    }
    next();
  }, upload.single('file'), async (request, response) => {
    const mode = request.get('X-Resume-Mode') ?? 'parse';
    if (!['parse', 'assess'].includes(mode)) throw new ResumeError(400, 'Invalid resume mode.');
    const file = request.file;
    if (!file?.size) throw new ResumeError(400, 'Choose a resume with content.');
    if (file.size > maxFileSize) throw new ResumeError(413, 'Upload a file up to 10 MiB.');

    const extension = extname(file.originalname).toLowerCase();
    if (!formats.has(extension)) throw new ResumeError(415, 'Choose a PDF or DOCX file.');

    const { jobId, status, published } = await store.submit({
      token: response.locals.uploadToken,
      file: file.buffer,
      assess: mode === 'assess',
      extension,
    });
    if (queue.mode === 'vercel' && status === 'queued' && !published) {
      try {
        await publishJob(store, queue, jobId);
      } catch (error) {
        console.error('Resume queue publish failed:', error.name);
        throw new ResumeError(503, 'The upload could not be confirmed. Retry with the same upload token.');
      }
    }
    response.status(202).json({ jobId, status });
  });

  app.get('/api/resumes/:jobId', async (request, response) => {
    const { jobId } = request.params;
    const job = jobIdPattern.test(jobId) && await store.get(jobId, response.locals.uploadToken);
    if (!job) throw new ResumeError(404, 'Resume job not found.');

    const { status, resume, error, errorStatus } = job;
    response.json({
      jobId: job.jobId,
      status,
      ...(status === 'ready' && { resume }),
      ...(status === 'failed' && { error, errorStatus }),
    });
  });

  app.use((error, request, response, next) => {
    if (request.aborted || response.destroyed) return;
    if (response.headersSent) return next(error);

    if (error instanceof ResumeError) return response.status(error.status).json({ error: error.message });
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return response.status(413).json({ error: 'Upload a file up to 10 MiB.' });
      }
      return response.status(400).json({ error: 'Upload one resume in the file field.' });
    }
    if (/^(Multipart: Boundary not found|Unexpected end of (form|file)|Malformed part header)$/.test(error.message)) {
      return response.status(400).json({ error: 'The upload was incomplete or malformed.' });
    }
    console.error('Resume request failed:', error.name);
    response.status(500).json({ error: 'The resume could not be processed.' });
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const store = createJobStore();
  const app = createApp({ store });
  await store.initialize();
  const port = Number(process.env.API_PORT || 4000);
  const host = process.env.API_HOST || '127.0.0.1';
  const server = app.listen(port, host, error => {
    if (error) throw error;
    console.log(`Resume API listening at http://${host}:${server.address().port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => void store.close()));
  }
}
