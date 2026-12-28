import {createJobStore} from './apps/api/src/jobs.js';
import {createProcessor} from './apps/api/src/worker.js';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
const store = createJobStore(), token = crypto.randomUUID();
const start = Date.now(), log = data => console.log(JSON.stringify({elapsedMs:Date.now()-start,...data}));
try {
const {jobId} = await store.submit({token,file:Buffer.from("synthetic"),extension:".pdf"});
const renew=store.renewLease;
let renewals = 0, calls = 0;
store.renewLease=async(...args)=>{const ok=await renew(...args); if(ok) renewals++; log({renewed:ok});return ok};
const run=createProcessor({store, readResume: async () => "synthetic", structureResume: async () => {calls++;await wait(34000);return {skills:[]}}});
const first=run(jobId);
await wait(32000);
const other=await run(jobId);
log({competingDelivery:other});
assert.equal(other.action,'retry');
assert.equal((await first).action,'ack');
const {status}=await store.get(jobId,token);
assert.equal(status,'ready');
assert.equal(calls,1);
assert.ok(renewals>=4);
log({status,renewals,simulatedModelCalls:calls});
} finally {await store.close()}
