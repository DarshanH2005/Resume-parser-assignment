import { readFileSync as read } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProcessor } from './apps/api/src/worker.js';
import { createJobStore } from './apps/api/src/jobs.js';
import { createQueue, publishJob } from './apps/api/src/queue.js';
import { Queue } from '@vercel/queue';
import { readResume, structureResume } from './apps/api/src/parse.js';
import { ResumeError } from './apps/api/src/errors.js';
import { normalizeSkills } from './apps/api/src/skills.js';
const { run, id, n, slots, count, mode, cap, live, fail, assess, warm } =
  JSON.parse(process.env.TRIAL);
// Benchmark-only reader for the trusted sample. One serialized process, including startup.
if (warm && cap !== 1) throw Error('Use one Python slot');
let child, lines;
async function reuse(bytes) {
  if (!child) {
    child = spawn(
      process.env.PARSER_PYTHON,
      [
        '-u',
        '-c',
        `
import sys,json,base64
from parser.extract import extract_text,symbol_ratings
for line in sys.stdin:
    ratings=[]
    try:
        text=extract_text('.pdf',base64.b64decode(line),ratings).strip()
    except Exception:
        print(json.dumps(dict(unreadable=True)))
        continue
    assert text and len(text)<=80000
    ratings.extend(symbol_ratings(text))
    print(json.dumps(dict(text=text,ratings=ratings)))
`,
      ],
      { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  }
  child.stdin.write(bytes.toString('base64') + '\n');
  const result = JSON.parse((await lines.next()).value);
  if (result.unreadable) throw new ResumeError(422, 'Unreadable PDF');
  return result;
}
if (live) process.env.OPENAI_API_KEY = read(0, 'utf8').trim();
const store = createJobStore(),
  q = createQueue(),
  sql = (s, ...p) => store.pool.query(s, p).then((r) => r.rows);
await store.initialize();
await sql('insert into trials(run,slot) values($1,$2)', run, id);
const data = read('/sample.pdf');
const ids = [];
const push =
  mode === 'push'
    ? new Queue({ region: 'iad1', deploymentId: null, routing: 'pin' })
    : null;
const topic = 'burst-' + run;
if (!id) {
  for (let i = 0; i < count; i++) {
    if (mode === 'direct') {
      ids.push(i);
      continue;
    }
    const { jobId } = await store.submit({
      token: crypto.randomUUID(),
      extension: '.pdf',
      file: fail && i === 1 ? Buffer.from('broken') : data,
      assess,
    });
    ids.push(push ? (await push.send(topic, { jobId })).messageId : jobId);
    if (mode === 'poll') await publishJob(store, q, jobId);
  }
  while ((await sql('select slot from trials where run=$1', run)).length < n)
    await sleep(25);
  await sql('update trials set startat=$1 where run=$2', Date.now() + 250, run);
}
let start;
while (!start) {
  start = Number(
    (
      await sql('select startat from trials where run=$1 and slot=$2', run, id)
    )[0].startat,
  );
  if (!start) await sleep(30);
}
await sleep(start - Date.now());
const t = () => Date.now() - start;
const report = {
  id,
  reads: [],
  models: [],
  completed: [],
  tokens: 0,
  requests: 0,
  deferrals: 0,
};
const orig = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const url = String(args[0]?.url ?? args[0]);
  if (!url.startsWith('https://api.openai.com/')) return orig(...args);
  report.requests++;
  const r = await orig(...args);
  if (r.ok) report.tokens += (await r.clone().json()).usage.total_tokens;
  return r;
};
let free = cap || slots,
  waiting = [],
  inject = fail;
async function extract(...args) {
  if (free) free--;
  else await new Promise((resolve) => waiting.push(resolve));
  const s = t();
  try {
    return warm ? await reuse(args[1]) : await readResume(...args);
  } finally {
    report.reads.push([s, t()]);
    if (waiting.length) waiting.shift()();
    else free++;
  }
}
async function model(...args) {
  const s = t();
  try {
    if (inject) {
      inject = false;
      throw new ResumeError(503, 'synthetic throttle', {
        retryable: true,
        retryAfterSeconds: 6,
      });
    }
    if (live) return await structureResume(...args);
    await sleep(1500);
    return { skills: ['ReactJS'], fullName: 'test' };
  } finally {
    report.models.push([s, t()]);
  }
}
let localDone = 0;
const complete = async (ok, valid) => {
  report.completed.push({ ms: t(), ok, valid });
  localDone++;
  await sql('update trials set done=done+1 where run=$1 and slot=$2', run, id);
};
for (const fn of ['ready', 'fail']) {
  const save = store[fn];
  store[fn] = async (...a) => {
    const result = await save(...a);
    if (result)
      await complete(
        fn === 'ready',
        fn === 'ready' &&
          !!a[2].fullName &&
          !!a[2].skills?.length &&
          (!assess || !!a[2].assessment?.length),
      );
    return result;
  };
}
const processJob = createProcessor({
  store,
  readResume: extract,
  structureResume: model,
});
// Simulate the platform notification only. SDK fetches the message and acknowledges it locally.
const callback = push?.handleCallback(
  async ({ jobId }) => {
    if ((await processJob(jobId)).action !== 'ack')
      throw Error('Retry requested');
  },
  { visibilityTimeoutSeconds: 30 },
);
let stop = false;
const timer = setInterval(async () => {
  if (t() > 120000) process.exit(3);
  if (
    localDone >= count ||
    Number(
      (await sql('select sum(done) as d from trials where run=$1', run))[0].d,
    ) >= count
  )
    stop = true;
}, 100);
async function consume() {
  while (!stop) {
    if (mode === 'poll') {
      const r = await q.receive(async (job) => {
        const result = await processJob(job);
        if (result.action === 'retry') report.deferrals++;
        return result;
      });
      if (!r.ok) await sleep(2000);
    } else if (mode === 'db') {
      const job = await store.nextJobId();
      if (!job || (await processJob(job)).action === 'retry') await sleep(200);
    } else {
      if (!ids.length) return;
      const job = ids.shift();
      if (push) {
        const r = await callback(
          new Request('http://localhost/consumer', {
            method: 'POST',
            headers: {
              'ce-type': 'com.vercel.queue.v2beta',
              'ce-vqsqueuename': topic,
              'ce-vqsconsumergroup': 'benchmark',
              'ce-vqsmessageid': job,
              'ce-vqsregion': 'iad1',
            },
          }),
        );
        if (!r.ok) throw Error('Callback failed ' + r.status);
      } else if (mode === 'direct') {
        const result = await model((await extract('.pdf', data)).text, assess);
        await complete(
          true,
          !!normalizeSkills(result.skills).length && !!result.fullName,
        );
      } else await processJob(job);
    }
  }
}
await Promise.all(Array.from({ length: slots }, consume));
clearInterval(timer);
child?.stdin.end();
report.peakMiB = Math.round(
  Number(read('/sys/fs/cgroup/memory.peak', 'utf8')) / 1048576,
);
report.cpuMs = Math.round(
  Number(read('/sys/fs/cgroup/cpu.stat', 'utf8').match(/usage_usec (\d+)/)[1]) /
    1000,
);
console.log(JSON.stringify(report));
await store.close();
