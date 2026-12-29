# Resume worker benchmarks · 28 December 2026

**Recommendation.** Keep one queue consumer process. Prototype one reusable Python reader and a bounded set of asynchronous model requests. Start at eight slots and qualify 15 on diverse files. Changing the current worker to 15 unrestricted slots alone made this batch slower.

## Live GPT-6 Luna · 15 copies of the same PDF per row

All 180 requests passed the basic result checks with 110,858 reported tokens and no retries. The last row includes assessment. Time starts when the waiting batch is released to the consumers. Median is the middle job completion, including queue wait. Finish is the last completion (also nearest-rank p95 for 15 jobs). Peak memory shows individual container peaks in MiB. CPU seconds are summed across replicas.

| Delivery | Workers × slots | Reader per worker | Median | Finish | Peak MiB | CPU s | Peak model calls | Tokens |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| Queue poll | 1 × 15 | Fresh per slot | 20.11 s | 20.694 s | 708 | 18.71 | 15 | 9,281 |
| Queue poll | 3 × 5 | Fresh per slot | 7.73 s | 7.918 s | 309, 329, 326 | 20.72 | 15 | 9,417 |
| Queue poll | 1 × 15 | Two at a time | 7.18 s | 12.708 s | 182 | 11.61 | 3 | 9,585 |
| Queue poll | 1 × 8 | Fresh per slot | 8.63 s | 15.584 s | 454 | 14.07 | 8 | 7,628 |
| Queue poll | 1 × 2 | Fresh per slot | 12.00 s | 19.668 s | 173 | 11.20 | 2 | 9,345 |
| PostgreSQL poll | 1 × 15 | Two at a time | 9.74 s | 13.250 s | 169 | 12.47 | 4 | 9,481 |
| Direct | 1 × 15 | Two at a time | 7.66 s | 13.250 s | 175 | 12.28 | 3 | 8,850 |
| Direct job IDs | 1 × 15 | Two at a time | 7.54 s | 12.505 s | 183 | 11.74 | 3 | 8,171 |
| Queue poll | 1 × 15 | Reuse one | 2.07 s | 2.315 s | 119 | 1.44 | 15 | 8,978 |
| Local push callback | 1 × 15 | Reuse one | 1.97 s | 2.533 s | 118 | 1.45 | 15 | 8,123 |
| Queue poll | 1 × 8 | Reuse one | 2.18 s | 3.180 s | 117 | 1.44 | 8 | 7,572 |
| Queue poll + assessment | 1 × 15 | Reuse one | 3.12 s | 3.445 s | 119 | 1.85 | 15 | 14,427 |

## Larger bursts · simulated model, real extraction and queue

50 jobs per row. A fixed 1.5 second wait replaced each model request. These results illustrate scheduling and resource use. They cannot predict provider throttling or sustained production speed. Each worker reused one Python process.

| Workers × slots | Median completion | p95 | Finish | Sum of peak MiB | CPU s |
|---|---:|---:|---:|---:|---:|
| 1 × 15 | 3.82 s | 6.82 s | 6.825 s | 124 | 1.70 |
| 3 × 5 | 3.77 s | 6.72 s | 6.727 s | 347 | 3.90 |
| 1 × 20 | 3.82 s | 5.34 s | 5.401 s | 125 | 1.74 |
| 1 × 25 | 3.25 s | 4.06 s | 4.069 s | 124 | 1.99 |
| 1 × 30 | 2.38 s | 3.87 s | 3.880 s | 125 | 1.68 |
| 1 × 50 | 2.38 s | 2.48 s | 2.484 s | 125 | 1.65 |
| 2 × 25 | 2.37 s | 2.43 s | 2.469 s | 241 | 3.09 |
| 5 × 10 | 2.81 s | 2.87 s | 2.881 s | 587 | 10.09 |

## Interpretation and boundaries

- **Fresh Python processes were expensive.** On one CPU, launching 15 concurrently delayed the first completed extraction to 15.24 s. Capping extraction at two preserved the process boundary, reduced peak memory from 708 to 182 MiB and brought the batch down to 12.71 s. Reuse cut it further to 2.32 s including the reader's first startup. No parsed text or model result was reused.
- **Keep the queue for durability.** Direct bypassed the queue and job checkpoints. Direct job IDs invoked the processor on preloaded IDs without a broker. PostgreSQL polling used the application's claim queries. Queue polling used the Vercel SDK and a disposable Vercel CLI broker. Differences of a few tenths of a second in individual runs do not establish a winner.
- **Push remains an option for intermittent traffic.** The local callback used the SDK with real local messages and a simulated notification. Both push and poll used the same Docker environment. Hosted routing, cold starts, packaging, idle provisioning, workload isolation and billing remain untested. No hosted workflow engine was deployed.
- **Method.** One run per configuration on Docker Desktop, one CPU and 1 GiB per worker. The benchmark uses the project processor, real Python extraction, normalization, local PostgreSQL 17 and instrumented consume loops. The timed path excludes container boot, upload, initial job publication, browser polling and maintenance. CPU and memory include harness overhead. Some auxiliary simulations overlapped on the same host. Results are directional. The 50-job table sums individual peaks, which may occur at different times.
- **Scope.** Repeated Maya Rao sample PDF. Live results were checked for a name, skills and when requested assessment entries. No full factual evaluation. This does not establish sustained throughput or a 1,000-resume service level. The reusable reader is a PDF-only experiment. Production needs DOCX parity, per-file timeouts, reader restart and recycling, memory limits, and cross-document isolation testing.

## Failure checks

In the 15-slot warm test, one corrupt PDF failed, 13 valid PDFs completed immediately on attempt one and one simulated throttling error recovered on attempt two. The retry respected the six-second delay and all 14 valid PDFs finished by 9.84 s. With fresh interpreters, a smaller five-job test likewise had four successes, one expected failure and one retry. Neither test simulates a hard process kill. See the [previous crash test](../queue-recovery-heartbeat/README.md) for the original worker.

## Evidence and reproduction

[Live batches](worker-bursts-live.jsonl) · [Warm live batches](worker-bursts-warm-live.jsonl) · [50-job simulation](worker-bursts-simulation.jsonl) · [Failure check](worker-bursts-warm-check.jsonl) · [Docker controller](../../scripts/burst.py) · [Worker harness](../../scripts/burst.mjs)

From the project root in PowerShell, set up a disposable environment with no host ports. Use a fresh database and broker. Wait until the broker logs report ready before executing a suite.

~~~powershell
docker build -t sc-burst:local .
docker run --rm -d --name sc-burst-pg -e POSTGRES_HOST_AUTH_METHOD=trust --tmpfs /var/lib/postgresql/data postgres:17-alpine -c listen_addresses=127.0.0.1
docker run -d --rm --name sc-burst-broker --network container:sc-burst-pg node:24-bookworm-slim sh -c 'mkdir /lab && cd /lab && echo sandbox > index.html && npx --yes vercel@69.10.0 dev --local --listen 127.0.0.1:3992 --queue-port 5793'
docker logs sc-burst-broker
docker exec sc-burst-pg psql -U postgres -c 'create table trials (run text, slot int, startat bigint, done int default 0, primary key(run,slot))'
python scripts/burst.py warm-check
python scripts/burst.py simulation
# Optional billable suites use OPENAI_API_KEY from .env. Run sequentially.
# python scripts/burst.py live
# python scripts/burst.py warm-live
docker stop sc-burst-broker
docker stop sc-burst-pg
~~~
Each run appends to the matching JSONL file. Only use the trusted sample in this benchmark.
