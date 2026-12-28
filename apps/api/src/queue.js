import { PollingQueueClient } from '@vercel/queue';
import { jobIdPattern } from './jobs.js';

const topic = 'resume-jobs';
const consumerGroup = 'resume-workers';

export async function publishJob(store, queue, jobId) {
  let timer;
  try {
    await Promise.race([
      queue.publish(jobId),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Queue publish timed out.')), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  await store.published(jobId);
}

class DeferDelivery extends Error {
  constructor(delaySeconds) {
    super('Resume job is not ready for acknowledgement.');
    this.delaySeconds = delaySeconds;
  }
}

export function createQueue() {
  const mode = process.env.QUEUE_MODE || 'vercel';
  if (mode === 'local') return { mode };
  if (mode !== 'vercel') throw new Error('QUEUE_MODE must be vercel or local.');

  const client = new PollingQueueClient({
    region: process.env.QUEUE_REGION || 'iad1',
    deploymentId: null,
  });
  return {
    mode,
    publish: jobId => client.send(topic, { jobId }, { idempotencyKey: jobId }),
    receive: processJob => client.receive(topic, consumerGroup, async message => {
      if (typeof message?.jobId !== 'string' || !jobIdPattern.test(message.jobId)) return;
      const result = await processJob(message.jobId);
      if (result.action === 'retry') throw new DeferDelivery(result.delaySeconds);
    }, {
      limit: 1,
      visibilityTimeoutSeconds: 30,
      retry: error => error instanceof DeferDelivery ? { afterSeconds: error.delaySeconds } : undefined,
    }),
  };
}
