import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ResumeError } from './errors.js';
import { createJobStore, maxAttempts } from './jobs.js';
import { readResume as readDocument, structureResume as structureDocument } from './parse.js';
import { createQueue, publishJob } from './queue.js';
import { normalizeSkills as normalize } from './skills.js';

const ack = { action: 'ack' };
const retry = delaySeconds => ({ action: 'retry', delaySeconds });
const cleanupIntervalMs = 60_000;
const retryDelays = [5, 20];

function startHeartbeat(renewLease, leaseMs, heartbeatMs) {
  let active = true;
  let pending;
  let timer = setTimeout(renew, heartbeatMs);

  function renew() {
    if (!active) return Promise.resolve(false);
    if (pending) return pending;

    clearTimeout(timer);
    const started = performance.now();
    pending = Promise.resolve().then(renewLease).then(
      owned => owned && performance.now() - started < leaseMs,
      () => false,
    ).then(owned => {
      pending = undefined;
      active &&= owned;
      if (active) timer = setTimeout(renew, heartbeatMs);
      return active;
    });
    return pending;
  }

  return {
    renew,
    async isCurrent() {
      await pending;
      return active;
    },
    async stop() {
      active = false;
      clearTimeout(timer);
      await pending;
    },
  };
}

export function createProcessor({
  store,
  readResume = readDocument,
  structureResume = structureDocument,
  normalizeSkills = normalize,
  leaseMs = 30_000,
  heartbeatMs = Math.min(10_000, Math.max(1, Math.floor(leaseMs / 3))),
  afterCheckpoint,
}) {
  return async function processJob(jobId) {
    const defer = async () => {
      const delay = await store.nextAttemptDelay(jobId);
      return delay ? retry(delay) : ack;
    };
    const job = await store.claim(jobId, leaseMs);
    if (!job) return defer();
    const { owner } = job;

    if (job.exhausted) {
      const error = new ResumeError(503, 'Resume processing could not finish. Try uploading it again.');
      return await store.fail(jobId, owner, error) ? ack : defer();
    }

    const heartbeat = startHeartbeat(() => store.renewLease(jobId, owner, leaseMs), leaseMs, heartbeatMs);
    try {
      let structured = job.structured;
      let ratings = job.rating_marks ?? [];
      if (structured === null) {
        let text = job.extracted_text;
        if (text === null) {
          const document = await readResume(job.extension, job.source);
          text = document.text ?? document;
          ratings = document.ratings ?? [];
          if (!await heartbeat.isCurrent() || !await store.saveText(jobId, owner, text, ratings)) return defer();
          await afterCheckpoint?.('text', jobId);
        }

        if (!await heartbeat.renew()) return defer();
        structured = await structureResume(text, job.assess);
        if (!await heartbeat.isCurrent() || !await store.saveStructured(jobId, owner, structured)) return defer();
        await afterCheckpoint?.('structured', jobId);
      }

      if (!await heartbeat.isCurrent()) return defer();
      const resume = { ...structured, skills: normalizeSkills(structured.skills) };
      const names = new Map(resume.skills.map(skill => [skill.toLowerCase(), skill]));
      const matched = new Map();
      for (const mark of ratings) {
        const skill = names.get(normalize([mark.skill])[0]?.toLowerCase());
        if (skill) matched.set(JSON.stringify([skill, mark.value, mark.scale]), { ...mark, skill });
      }
      if (matched.size) resume.selfRatings = [...matched.values()];
      return await store.ready(jobId, owner, resume) ? ack : defer();
    } catch (error) {
      if (!(error instanceof ResumeError)) throw error;
      if (!await heartbeat.isCurrent()) return defer();
      const delay = Math.max(retryDelays[job.attempt - 1] || 0, error.retryAfterSeconds);
      if (error.retryable && job.attempt < maxAttempts && delay < 86_400) {
        return await store.retry(jobId, owner, delay) ? retry(delay) : defer();
      }
      return await store.fail(jobId, owner, error) ? ack : defer();
    } finally {
      await heartbeat.stop();
    }
  };
}

export async function runWorker({ store, queue, signal, concurrency = Number(process.env.WORKER_CONCURRENCY || 2) }) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('WORKER_CONCURRENCY must be a positive integer.');
  }
  const processJob = createProcessor({ store });
  const pause = ms => wait(ms, undefined, { signal }).catch(error => {
    if (error.name !== 'AbortError') throw error;
  });

  const consume = async () => {
    while (!signal?.aborted) {
      try {
        if (queue.mode === 'local') {
          const jobId = await store.nextJobId();
          if (!jobId || (await processJob(jobId)).action === 'retry') await pause(200);
        } else {
          const result = await queue.receive(processJob);
          if (!result.ok) await pause(2_000);
        }
      } catch (error) {
        console.error('Resume job processing failed:', error.name);
        await pause(5_000);
      }
    }
  };

  const maintain = async () => {
    let cleanupAt = 0;
    while (!signal?.aborted) {
      try {
        if (Date.now() >= cleanupAt) {
          await store.expire();
          cleanupAt = Date.now() + cleanupIntervalMs;
        }
        if (queue.mode !== 'local') {
          const jobId = await store.claimPublish();
          if (jobId) {
            await publishJob(store, queue, jobId);
            continue;
          }
        }
        await pause(queue.mode === 'local' ? cleanupIntervalMs : 1_000);
      } catch (error) {
        console.error('Resume job maintenance failed:', error.name);
        await pause(5_000);
      }
    }
  };

  await store.initialize();
  console.log(`Resume worker polling in ${queue.mode} mode`);
  await Promise.all([maintain(), ...Array.from({ length: concurrency }, consume)]);
}

async function main() {
  const queue = createQueue();
  const store = createJobStore();
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  try {
    await runWorker({ store, queue, signal: controller.signal });
  } finally {
    await store.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
