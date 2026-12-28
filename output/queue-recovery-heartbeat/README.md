# Worker crash recovery · 25 December 2026

**The interrupted job reached ready in 28.301 seconds, down from 90.659 seconds.** That saved 62.358 seconds (68.8%) in this pair of runs. Each run used three live OpenAI requests. No resume needed a second request.

| Interval for Jordan Lee | [Original events](../queue-recovery/events.jsonl) | [Docker worker events](events.jsonl) |
|---|---:|---:|
| Queue visibility and database lease, each | 90 s | 30 s |
| Worker stopped to replacement launch | 6.071 s | 6.000 s |
| Replacement launch to ready | 84.588 s | 22.301 s |
| Worker stopped to ready | 90.659 s | 28.301 s |
| Second successful claim to ready | 2 ms | 1 ms |
| Claims / OpenAI calls | 2 / 1 | 2 / 1 |

## What we ran

Both runs used the same three PDFs, a single worker slot, Vercel CLI's local queue broker, PostgreSQL and live GPT-6 Luna requests. We kept the broker and database running throughout. The repeat used an isolated database and a Linux amd64 Docker worker running as UID 10001. A temporary observer wrapped the production worker methods to record events, count requests to OpenAI and pause immediately after the second structured JSON write. Docker sent SIGKILL to the first container. A fresh container used the same queue and database.

Times use the event timestamps in milliseconds. Stop is the recorded process exit (Docker FinishedAt in the repeat). Restart is the launch request. Ready is the committed database result. Browser polling can add time before display. The after-crash measurement includes the six seconds offline.

## What happened after the kill

| Time from kill | Observed event |
|---:|---|
| −0.062 s | The worker saved Jordan's validated JSON. |
| 0.000 s | The worker exited with code 137. [Maya](01-maya-rao-professional.png) was ready. Jordan was processing with text and JSON saved. Samir was queued. |
| 6.000 s | The controller started a replacement. Its Node process reported online 391 ms later. |
| 8.273 s | [Samir](03-samir-das-overlapping-experience.png) was ready. The worker could handle other jobs while Jordan's original claim expired. |
| 28.298 s | The broker delivered Jordan again. |
| 28.300 s | Attempt two found both checkpoints. The worker skipped document extraction and OpenAI. |
| 28.301 s | [Jordan](02-jordan-lee-independent-project.png) was ready. The broker receive completed one millisecond later. |

All three OpenAI responses were HTTP 200. Request-to-response times in the repeat were 3.533 s for Maya, 3.214 s for Jordan and 1.244 s for Samir. The only request after restart was Samir's first.

## Why it was faster

The recovery delay comes from queue visibility, database ownership and pickup time. Both timers now start at 30 seconds and run concurrently. They were already counting down during Jordan's model call. The first database snapshot after the kill showed 26.5 seconds remaining. No timer restarts when a replacement launches. Docker packages the worker. The shorter leases reduce the wait.

All three live calls finished before a periodic heartbeat was due. In a [separate 34-second simulated call](long-job.jsonl), the worker renewed PostgreSQL ownership just before the call and again near 10, 20 and 30 seconds. A competing delivery at 32 seconds was deferred. The first worker saved the result with one simulated call.

**Limits.** This is one run per configuration with a local broker. It does not establish a hosted recovery guarantee or isolate all timing differences. An in-flight request can still incur a second charge if the worker dies before saving the response. The [worker tests](../../tests/test_resume_worker.js) also cover lost acknowledgements and stale ownership.
