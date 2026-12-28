import { createJobStore } from './jobs.js';
import { createApp } from './server.js';

// Vercel serves the Express app directly. The standalone server owns its own listener.
async function hostedApp() {
  if (!process.env.DATABASE_URL || !process.env.OPENAI_API_KEY) {
    return (_request, response) => {
      response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ error: 'Resume processing is unavailable until server setup is complete.' }));
    };
  }
  const store = createJobStore();
  await store.initialize();
  return createApp({ store });
}

export default await hostedApp();
