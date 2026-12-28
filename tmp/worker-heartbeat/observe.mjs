import {createQueue} from './apps/api/src/queue.js';
import {createJobStore} from './apps/api/src/jobs.js';
import {runWorker} from './apps/api/src/worker.js';
import {readFileSync} from 'node:fs';
process.env.OPENAI_API_KEY=readFileSync(0,'utf8').trim();
if(!process.env.OPENAI_API_KEY) throw Error('no credentials');
const phase=process.env.DEMO_PHASE;
const store=createJobStore(),queue=createQueue();
if(queue.mode!=='vercel'||process.env.VERCEL_QUEUE_BASE_URL!=='http://127.0.0.1:5793')throw Error('Expected the isolated broker');
let job=null, count=0;
function log(event,data={}){console.log(JSON.stringify({ts:Date.now(),event,phase,job,...data}));}
log('worker online',{uid:process.getuid()});
const request=globalThis.fetch;
globalThis.fetch=async function(input,init){
 const url=new URL(input.url??input);
 if(url.hostname!=='api.openai.com'||!url.pathname.endsWith('/responses'))return request(input,init);
 log('OpenAI request',{method:init?.method??input.method,model:typeof init?.body==='string'?JSON.parse(init.body).model:null});
 const response=await request(input,init);
 log('OpenAI response',{http:response.status,requestId:response.headers.get('x-request-id')?.slice(-12)});
 return response;
};
const receive=queue.receive;
queue.receive=async processor=>{
 let id;
 const result=await receive(async uuid=>{id=job=uuid.slice(0,8);log('delivery');const disposition=await processor(uuid);log('handler finished',disposition);return disposition});
 if(id)log('broker receive completed',{ok:result.ok});
 return result;
};
const claim=store.claim;
store.claim=async(...args)=>{
 const row=await claim(...args);
 if(row)log('claim',{attempt:row.attempt,text:row.extracted_text!==null,luna_json:row.structured!==null,leaseMs:args[1]});
 return row;
};
for (const fn of ['saveText','saveStructured','ready','renewLease','fail','retry']){
 const commit=store[fn];
 store[fn]=async(...args)=>{
  const saved=await commit(...args);
  if(saved)log(fn);
  if(saved&&fn==='saveStructured'&&phase==='before'&&++count===2){
   log('pause for forced stop');
   await new Promise(()=>{});
  }
  return saved;
 };
}
const controller=new AbortController();
process.once('SIGTERM',()=>controller.abort());
await runWorker({store,queue,concurrency:1,signal:controller.signal});
await store.close();
