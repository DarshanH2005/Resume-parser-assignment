// Run from the repository root with node --env-file=.env scripts/openai-capacity.mjs --live
// Default: up to 20 billable requests. Add --staircase for 110 parse-only calls instead.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import OpenAI from 'openai';
import { readResume, structureResume } from '../apps/api/src/parse.js';

if (!process.argv.includes('--live') || !process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL ||
    (process.env.OPENAI_MODEL && process.env.OPENAI_MODEL !== 'gpt-6-luna')) {
  throw Error('Requires --live, OPENAI_API_KEY and the default OpenAI endpoint and Luna model.');
}
const sample = '01-maya-rao-professional.pdf';
const { text } = await readResume('.pdf', await readFile('demo-resumes/' + sample));
const started = new Date().toISOString();
const report = { started, sample, method: 'One batch per setting. Same extracted text. SDK through validation, no retries. No queue or browser.', probes: [], batches: [] };
const path = 'output/benchmarks/openai-capacity-' + started.replace(/[:.]/g,'-') + '.json';
await mkdir('output/benchmarks', {recursive:true});
const save = () => writeFile(path, JSON.stringify(report,null,2)+'\n');
console.log(path);
const context = new AsyncLocalStorage();
const original = globalThis.fetch;
let active = 0, peak = 0;
globalThis.fetch = async (...args) => {
  const row = context.getStore();
  peak = Math.max(peak, ++active);
  try {
    const response = await original(...args);
    row.http = response.status;
    row.limits = Object.fromEntries([...response.headers].filter(([k]) => k.startsWith('x-ratelimit-') || k === 'retry-after'));
    if (response.ok) {
      const {usage,model} = await response.clone().json();
      Object.assign(row, {model, usage});
    }
    return response;
  } finally { active--; }
};
async function measure(fn) {
  const row = {};
  const start = performance.now();
  try { await context.run(row,fn); row.ok = true; }
  catch(e) { row.ok = false; row.error = e.name; }
  row.ms = Math.round(performance.now()-start);
  return row;
}
const staircase = process.argv.includes('--staircase');
const client = new OpenAI({maxRetries:0,timeout:30000});
for(const model of staircase ? [] : ['gpt-6-luna','gpt-6.1-terra','gpt-6.2-sol']) {
  const row = await measure(()=>client.responses.create({model, input:'Reply only OK', max_output_tokens:32,store:false}));
  report.probes.push({requested:model,...row});
  console.log(model,row.http,row.limits?.['x-ratelimit-limit-requests'],row.limits?.['x-ratelimit-limit-tokens']);
  await save();
  if ([401,429].includes(row.http)) break;
}
if(staircase || (report.probes.length===3 && !report.probes.some(r=>r.http===429 || r.http===401))){
  const settings = staircase ? [10,20,30,50].map(n=>[n,false]) : [[1,false],[3,false],[8,false],[5,true]];
  for(const [count,assess] of settings) {
    peak = 0;
    const start = performance.now();
    const rows = await Promise.all(Array.from({length:count},()=>measure(async()=>{
      const result = await structureResume(text,assess);
      if(!result.fullName || !result.skills.length || (assess && !result.assessment)) throw Error('Missing required sample fields');
    })));
    const elapsedMs = Math.round(performance.now()-start);
    const times = rows.map(r=>r.ms).sort((a,b)=>a-b);
    const passed = rows.filter(r=>r.ok).length;
    const tokens = key=>rows.reduce((s,r)=>s+(r.usage?.[key]??0),0);
    const summary = { count, assess, peak, elapsedMs, passed, failed:count-passed,
      perSecond: Number((passed*1000/elapsedMs).toFixed(3)),
      p95Ms:times[Math.ceil(count*.95)-1], maxMs:times.at(-1),
      inputTokens:tokens('input_tokens'),outputTokens:tokens('output_tokens'),totalTokens:tokens('total_tokens'),
      medianMs:(times[Math.floor(count/2)] + times[Math.floor((count-1)/2)])/2,
      meanTokens:Math.round(rows.reduce((s,r)=>s+(r.usage?.total_tokens??0),0)/count)};
    console.log(JSON.stringify(summary));
    report.batches.push({...summary,rows});
    await save();
    if (rows.some(r=>[401,403,429].includes(r.http)) || (summary.failed && (!staircase || summary.failed/count>=0.1))) break;
  }
}
