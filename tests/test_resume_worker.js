const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');

const resume = {
  fullName: 'Jamie Example',
  email: null,
  phone: null,
  skills: ['react js'],
  experience: [],
  education: [],
  projects: [],
  certifications: [],
};
const normalizedResume = { ...resume, skills: ['React'] };
const leaseMs = 700;
const heartbeatMs = 50;
let store;
let createProcessor;
let publishJob;
let ResumeError;

before(async () => {
  assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL to an isolated test database');
  const { createJobStore } = await import('../apps/api/src/jobs.js');
  ({ createProcessor } = await import('../apps/api/src/worker.js'));
  ({ publishJob } = await import('../apps/api/src/queue.js'));
  ({ ResumeError } = await import('../apps/api/src/errors.js'));
  store = createJobStore();
  await store.initialize();
});

after(async () => {
  await store?.close();
});

async function submit(t) {
  const file = Buffer.from('document fixture');
  const { jobId, status } = await store.submit({ token: randomUUID(), file, extension: '.pdf' });
  t.after(() => store.pool.query('DELETE FROM resume_jobs WHERE id = $1', [jobId]));
  assert.equal(status, 'queued');
  return jobId;
}

async function readJob(jobId) {
  const { rows } = await store.pool.query(
    `SELECT status, attempt, source, extracted_text, structured, resume, error_status, owner, lease_until
     FROM resume_jobs WHERE id = $1`,
    [jobId],
  );
  assert.equal(rows.length, 1);
  return rows[0];
}

function parserStages(calls) {
  return {
    async readResume(extension, file) {
      calls.push('read');
      assert.equal(extension, '.pdf');
      assert.deepEqual(file, Buffer.from('document fixture'));
      return 'Jamie Example';
    },
    async structureResume(text) {
      calls.push('structure');
      assert.equal(text, 'Jamie Example');
      return resume;
    },
    normalizeSkills(skills) {
      calls.push('normalize');
      assert.deepEqual(skills, resume.skills);
      return normalizedResume.skills;
    },
  };
}

async function makeRetryDue(jobId) {
  await store.pool.query(
    "UPDATE resume_jobs SET available_at = now() - interval '1 second' WHERE id = $1",
    [jobId],
  );
}

async function expireLease(jobId) {
  await store.pool.query(
    "UPDATE resume_jobs SET lease_until = now() - interval '1 second' WHERE id = $1",
    [jobId],
  );
}

test('redelivery uses saved model output after the worker stops at that checkpoint', async t => {
  const jobId = await submit(t);
  const calls = [];
  const stages = parserStages(calls);
  const stopped = new Error('Worker stopped at the saved model output checkpoint');
  const renewLease = t.mock.method(store, 'renewLease');
  const processUntilStopped = createProcessor({
    store,
    ...stages,
    leaseMs,
    heartbeatMs,
    async afterCheckpoint(stage, checkpointJobId) {
      assert.equal(checkpointJobId, jobId);
      if (stage === 'structured') throw stopped;
    },
  });

  await assert.rejects(processUntilStopped(jobId), error => error === stopped);
  assert.deepEqual(calls, ['read', 'structure']);
  const checkpoint = await readJob(jobId);
  assert.equal(checkpoint.status, 'processing');
  assert.deepEqual(checkpoint.structured, resume);
  assert.equal(checkpoint.resume, null);

  const renewalsBeforeRecovery = renewLease.mock.callCount();
  await wait(heartbeatMs * 3);
  assert.equal(renewLease.mock.callCount(), renewalsBeforeRecovery);
  assert.equal((await readJob(jobId)).lease_until.getTime(), checkpoint.lease_until.getTime());

  await expireLease(jobId);
  const redelivery = createProcessor({ store, ...stages });
  assert.deepEqual(await redelivery(jobId), { action: 'ack' });
  assert.deepEqual(calls, ['read', 'structure', 'normalize']);
  const finished = await readJob(jobId);
  assert.equal(finished.status, 'ready');
  assert.deepEqual(finished.resume, normalizedResume);
  assert.equal(finished.source, null);
  assert.equal(finished.extracted_text, null);
  assert.equal(finished.structured, null);
});

test('redelivery after losing the acknowledgment preserves the completed job', async t => {
  const jobId = await submit(t);
  const calls = [];
  const stages = parserStages(calls);
  const firstDelivery = createProcessor({ store, ...stages });

  // Leave the acknowledgment unsent and deliver the same job to a new processor.
  await firstDelivery(jobId);
  const finished = await readJob(jobId);
  assert.equal(finished.status, 'ready');
  assert.deepEqual(finished.resume, normalizedResume);
  const redelivery = createProcessor({ store, ...stages });
  assert.deepEqual(await redelivery(jobId), { action: 'ack' });
  assert.deepEqual(await readJob(jobId), finished);
  assert.deepEqual(calls, ['read', 'structure', 'normalize']);
});

test('heartbeats keep concurrent deliveries out after the original lease deadline', async t => {
  const jobId = await submit(t);
  const calls = [];
  const stages = parserStages(calls);
  const modelStarted = Promise.withResolvers();
  const releaseModel = Promise.withResolvers();
  const renewLease = t.mock.method(store, 'renewLease');
  const firstProcessor = createProcessor({
    store,
    ...stages,
    leaseMs,
    heartbeatMs,
    async structureResume(text) {
      modelStarted.resolve();
      await releaseModel.promise;
      return stages.structureResume(text);
    },
  });
  const firstDelivery = firstProcessor(jobId);

  try {
    await Promise.race([
      modelStarted.promise,
      firstDelivery.then(() => assert.fail('The first delivery finished before calling the model')),
    ]);
    const firstLease = (await readJob(jobId)).lease_until;
    await wait(leaseMs + heartbeatMs);
    const active = await readJob(jobId);
    assert.ok(Date.now() > firstLease.getTime());
    assert.ok(active.lease_until > firstLease);
    assert.equal(active.attempt, 1);
    const duplicateDelivery = createProcessor({ store, ...stages });
    const duplicates = await Promise.all([duplicateDelivery(jobId), duplicateDelivery(jobId)]);
    assert.deepEqual(duplicates.map(result => result.action), ['retry', 'retry']);
    assert.deepEqual(calls, ['read']);
  } finally {
    releaseModel.resolve();
    assert.deepEqual(await firstDelivery, { action: 'ack' });
  }
  assert.deepEqual(calls, ['read', 'structure', 'normalize']);
  const finished = await readJob(jobId);
  assert.equal(finished.attempt, 1);
  assert.equal(finished.owner, null);
  assert.equal(finished.lease_until, null);
  const renewalsAtCompletion = renewLease.mock.callCount();
  await wait(heartbeatMs * 3);
  assert.equal(renewLease.mock.callCount(), renewalsAtCompletion);
});

test('an expired owner cannot renew its lease or write after another worker claims the job', async t => {
  const jobId = await submit(t);
  const first = await store.claim(jobId, 30_000);
  await expireLease(jobId);
  assert.equal(await store.renewLease(jobId, first.owner, 30_000), false);
  assert.equal(await store.saveText(jobId, first.owner, 'stale text'), false);

  const second = await store.claim(jobId, 30_000);
  assert.equal(second.attempt, 2);
  assert.notEqual(second.owner, first.owner);
  assert.equal(await store.renewLease(jobId, first.owner, 30_000), false);
  assert.equal(await store.saveStructured(jobId, first.owner, resume), false);
  assert.equal(await store.ready(jobId, first.owner, normalizedResume), false);
  assert.equal(await store.retry(jobId, first.owner, 5), false);
  assert.equal(await store.fail(jobId, first.owner, new ResumeError(503, 'Failed')), false);

  const active = await readJob(jobId);
  assert.equal(active.owner, second.owner);
  assert.equal(active.status, 'processing');
  assert.equal(active.extracted_text, null);
  assert.equal(active.structured, null);
  assert.equal(active.resume, null);
  assert.equal(await store.ready(jobId, second.owner, normalizedResume), true);
});

test('the worker skips the model if its lease expires after saving extracted text', async t => {
  const jobId = await submit(t);
  const calls = [];
  const stages = parserStages(calls);
  const process = createProcessor({
    store,
    ...stages,
    async afterCheckpoint(stage) {
      if (stage === 'text') await expireLease(jobId);
    },
  });

  assert.equal((await process(jobId)).action, 'retry');
  assert.deepEqual(calls, ['read']);
  const checkpoint = await readJob(jobId);
  assert.equal(checkpoint.status, 'processing');
  assert.equal(checkpoint.extracted_text, 'Jamie Example');
  assert.equal(checkpoint.structured, null);
  assert.equal(checkpoint.resume, null);

  const redelivery = createProcessor({ store, ...stages });
  assert.deepEqual(await redelivery(jobId), { action: 'ack' });
  assert.deepEqual(calls, ['read', 'structure', 'normalize']);
  assert.equal((await readJob(jobId)).attempt, 2);
});

test('a model result cannot overwrite a job reclaimed during the model call', async t => {
  const jobId = await submit(t);
  const calls = [];
  const stages = parserStages(calls);
  const replacement = { ...normalizedResume, fullName: 'Replacement result' };
  const process = createProcessor({
    store,
    ...stages,
    async structureResume(text) {
      await expireLease(jobId);
      const second = await store.claim(jobId, 30_000);
      assert.equal(second.attempt, 2);
      assert.equal(await store.ready(jobId, second.owner, replacement), true);
      return stages.structureResume(text);
    },
  });

  assert.deepEqual(await process(jobId), { action: 'ack' });
  assert.deepEqual(calls, ['read', 'structure']);
  const finished = await readJob(jobId);
  assert.equal(finished.status, 'ready');
  assert.equal(finished.attempt, 2);
  assert.deepEqual(finished.resume, replacement);
});

test('OpenAI errors distinguish throttling from quota and credential failures', async t => {
  const { structureResume } = await import('../apps/api/src/parse.js');
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'mock-only';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
  let response;
  const request = t.mock.method(globalThis, 'fetch', async () => response);
  for (const [status, code, retryable] of [
    [429, 'rate_limit_exceeded', true], [429, 'insufficient_quota', false],
    [401, 'invalid_api_key', false], [503, 'server_error', true],
  ]) {
    response = Response.json({ error: { code, message: 'fixture' } },
      { status, headers: { 'Retry-After': '12' } });
    await assert.rejects(structureResume('fixture'), error =>
      error instanceof ResumeError && error.retryable === retryable &&
      (!retryable || error.retryAfterSeconds === 12));
  }
  assert.equal(request.mock.callCount(), 4);
});

test('a transient model error schedules a retry and reuses extracted text', async t => {
  const jobId = await submit(t);
  const calls = [];
  const stages = parserStages(calls);
  let modelAttempts = 0;
  const process = createProcessor({
    store,
    ...stages,
    async structureResume(text) {
      modelAttempts += 1;
      if (modelAttempts === 1) {
        throw new ResumeError(503, 'Provider is busy', { retryable: true, retryAfterSeconds: 12 });
      }
      return stages.structureResume(text);
    },
  });

  assert.deepEqual(await process(jobId), { action: 'retry', delaySeconds: 12 });
  const retry = await readJob(jobId);
  assert.equal(retry.status, 'retrying');
  assert.equal(retry.owner, null);
  assert.equal(retry.lease_until, null);
  assert.equal(retry.attempt, 1);
  assert.equal(retry.extracted_text, 'Jamie Example');
  assert.equal(retry.structured, null);
  assert.equal((await process(jobId)).action, 'retry');
  assert.equal(modelAttempts, 1);

  await makeRetryDue(jobId);
  assert.deepEqual(await process(jobId), { action: 'ack' });
  assert.equal(modelAttempts, 2);
  assert.deepEqual(calls, ['read', 'structure', 'normalize']);
  const finished = await readJob(jobId);
  assert.equal(finished.status, 'ready');
  assert.equal(finished.attempt, 2);
  assert.deepEqual(finished.resume, normalizedResume);
});

test('the worker stops retrying when a transient error exhausts its attempts', async t => {
  const jobId = await submit(t);
  const calls = [];
  const process = createProcessor({
    store,
    ...parserStages(calls),
    async structureResume() {
      calls.push('structure');
      throw new ResumeError(503, 'Provider is busy', { retryable: true });
    },
  });

  assert.deepEqual(await process(jobId), { action: 'retry', delaySeconds: 5 });
  await makeRetryDue(jobId);
  assert.deepEqual(await process(jobId), { action: 'retry', delaySeconds: 20 });
  await makeRetryDue(jobId);
  assert.deepEqual(await process(jobId), { action: 'ack' });
  assert.deepEqual(await process(jobId), { action: 'ack' });
  assert.deepEqual(calls, ['read', 'structure', 'structure', 'structure']);

  const failed = await readJob(jobId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.owner, null);
  assert.equal(failed.lease_until, null);
  assert.equal(failed.attempt, 3);
  assert.equal(failed.error_status, 503);
  assert.equal(failed.source, null);
  assert.equal(failed.extracted_text, null);
  assert.equal(failed.structured, null);
  assert.equal(failed.resume, null);
});

test('the outbox retries after a publish failure and republishes after message expiration', async t => {
  const jobId = await submit(t);
  const unavailable = new Error('Broker is temporarily unavailable');
  const deliveries = [];
  const queue = {
    async publish(id) {
      deliveries.push(id);
      if (deliveries.length === 1) throw unavailable;
    },
  };

  await store.pool.query(
    "UPDATE resume_jobs SET publish_after = now() - interval '1 second' WHERE id = $1",
    [jobId],
  );
  assert.equal(await store.claimPublish(), jobId);
  await assert.rejects(publishJob(store, queue, jobId), error => error === unavailable);
  assert.equal(await store.claimPublish(), undefined);
  assert.equal((await readJob(jobId)).status, 'queued');

  // Move the outbox past the failed attempt's publish lease.
  await store.pool.query(
    "UPDATE resume_jobs SET publish_after = now() - interval '1 second' WHERE id = $1",
    [jobId],
  );
  assert.equal(await store.claimPublish(), jobId);
  await publishJob(store, queue, jobId);
  assert.equal(await store.claimPublish(), undefined);

  // Move the clock past the broker message's retention while the job is still pending.
  await store.pool.query(
    `UPDATE resume_jobs
     SET published_at = now() - interval '25 hours', publish_after = now() - interval '1 hour'
     WHERE id = $1`,
    [jobId],
  );
  assert.equal(await store.claimPublish(), jobId);
  await publishJob(store, queue, jobId);
  assert.equal(await store.claimPublish(), undefined);
  assert.deepEqual(deliveries, [jobId, jobId, jobId]);
  const { rows: [message] } = await store.pool.query(
    'SELECT published_at > now() - interval \'1 minute\' AS published FROM resume_jobs WHERE id = $1',
    [jobId],
  );
  assert.equal(message.published, true);
});

test('assessment keeps source-backed quotes with aliases and drops unrelated evidence', async () => {
  const { groundAssessment } = await import('../apps/api/src/parse.js');
  const parsed = groundAssessment({
    skills: ['ReactJS', 'React', 'AWS'],
    assessment: [
      { skill: 'React', quote: 'Built with ReactJS.', context: 'Applied' },
      { skill: 'AWS', quote: 'Built with ReactJS.', context: 'Applied' },
      { skill: 'AWS', quote: 'Managed AWS.', context: 'Applied' },
    ],
  }, 'Built with ReactJS.');
  assert.deepEqual(parsed.assessment.map(item => [item.skill, item.evidence.length]), [['React', 1], ['AWS', 0]]);
});

test('assessment mode survives claims and activity excludes private content', async () => {
  const token = randomUUID();
  const input = { token, file: Buffer.from('private document'), extension: '.pdf', assess: true };
  const {jobId} = await store.submit(input);
  try {
    await assert.rejects(store.submit({ ...input, assess: false }));
    const claim = await store.claim(jobId, 30000);
    assert.equal(claim.assess, true);
    const row = (await store.activity()).find(entry => entry.ref === jobId.slice(0,8));
    assert.equal(row.stage, 'Reading file');
    assert.deepEqual(Object.keys(row).sort(), ['assess','attempt','ref','stage','status','submittedAt']);
  } finally {
    await store.pool.query('DELETE FROM resume_jobs WHERE id = $1', [jobId]);
  }
});
