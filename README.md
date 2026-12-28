# Resume parser

Read the [architecture and decision guide](ARCHITECTURE.md) or its [PDF edition](output/pdf/resume-parser-architecture.pdf) for the API contract, queue alternatives, skill normalization, benchmarks, recovery trace and proposed deployment.

Upload a PDF or DOCX resume with selectable text. Image-only scans return an error. For PDFs with both text and scanned pages, the worker uses the available text. The API returns a job ID while a separate worker extracts the text, calls OpenAI and normalizes skills. The page checks progress and displays the structured resume and JSON.

## Skill graphics

Both modes can return an optional `selfRatings` list. Each item has a normalized skill, value, scale and source. Python reads same-line filled and empty stars, dots, squares or blocks (3–10 marks) in selectable PDF or DOCX text. It also estimates the fill of simple PDF bars drawn over longer tracks with a label on the left. For example, a 70% fill describes the graphic only. A candidate's self-rating does not verify experience.

The worker saves the marks with extracted text, then keeps only labels matching extracted skills after alias normalization. No extra model request is needed. A missing rating means no supported graphic matched. Scanned graphics, arbitrary images, bars with labels above them and solid stars without a visible scale can be missed. Check estimated bars against the original layout.

## Run locally

Install Node.js 24, Python 3.12 or later, and uv. Set `OPENAI_API_KEY` in the project `.env` using the template in `.env.example`.

```powershell
npm.cmd ci
uv sync --locked
npm.cmd run dev
```

Open [localhost:3000](http://localhost:3000). On macOS or Linux, use `npm` in place of `npm.cmd`. The development command starts Next.js, Express, a worker and a loopback-only PostgreSQL instance. Its data and password stay in the ignored `.resume-local/` directory. Set `DATABASE_URL` to use an existing database instead.

Development defaults to `QUEUE_MODE=local`. In this mode the worker picks up jobs directly from PostgreSQL. Actual uploads still call OpenAI. The default is `gpt-6-luna` with reasoning effort `none` and `store: false`. Other models use their default reasoning settings.

## Run with Vercel Queues

1. Set `QUEUE_MODE=vercel`, the same `QUEUE_REGION` (default `iad1`) and the same private `DATABASE_URL` on the API and worker. Use one database per queue environment. Both processes need access to the same Vercel project and a valid, refreshed OIDC identity. See [Vercel poll mode](https://vercel.com/docs/queues/poll-mode).
2. Run `npm run start --workspace @resume/api` and `npm run worker --workspace @resume/api` as separate supervised processes. The worker needs Python, the locked uv dependencies, and the OpenAI key. The database role needs permission to create the jobs table and indexes on first startup.
3. Build the web app with `npm run build` and serve it with `npm run start --workspace @resume/web`. Next.js forwards `/api` to the local Express process on port 4000 by default. Use `RESUME_API_ORIGIN` at build time for a different API origin. Keep the upload path capable of accepting 10 MiB plus multipart overhead. A [Vercel Function has a smaller request limit](https://vercel.com/docs/vercel-blob/client-upload), so use a suitable reverse proxy to Express for full-size uploads.

The worker pulls IDs from `resume-jobs` in group `resume-workers`. There is no push trigger. `WORKER_CONCURRENCY` defaults to two simultaneous jobs per worker process. Scale that limit and replica count against available memory and OpenAI rate limits. Monitor queue age, retries, database capacity and time to completion.

## Hosted project on Vercel

[Production](https://skillscapital-resume-parser.vercel.app) uses Vercel Authentication for all domains. Keep access restricted because uploads can spend OpenAI credits. The [deployment configuration](vercel.json) routes `/api/*` to the [Express entry point](apps/api/src/vercel.js) and other requests to Next.js. The hosted picker allows 4 MiB to fit the [Hobby request limit](https://vercel.com/docs/functions/limitations#request-body-size). Local uploads still allow 10 MiB.

Set production-only `DATABASE_URL` and `OPENAI_API_KEY` before serving jobs. The app defaults to Vercel Queues in `iad1`. The worker uses Vercel's rotating identity. No separate queue credentials are needed on Vercel. A preview needs its own isolated database and worker to process files.

The [Dockerfile](Dockerfile) runs as a [Vercel daemon](https://vercel.com/docs/daemons) with 1 GiB of memory. After changing the production environment, redeploy from the repository root. A manual scale override persists across deployments.

```powershell
npx.cmd vercel@69.10.0 deploy --prod
npx.cmd vercel@69.10.0 daemons scale worker --reset
npx.cmd vercel@69.10.0 daemons inspect worker
```

To conserve [Hobby quota](https://vercel.com/docs/daemons/limits) between demos, first let active jobs finish, then run `npx.cmd vercel@69.10.0 daemons scale worker iad1=0`. Uploads can queue while paused. Resume with the reset command above. PostgreSQL maintenance queries keep the database active and [queue polling](https://vercel.com/docs/queues/pricing) uses operations even during idle periods.

## Run the worker in Docker

From the repository root, build the Linux worker. Use it in place of the standalone worker command above. The image contains Node 24, Python 3.13 and the locked parser dependencies. It runs as UID 10001 without a listening port.

```powershell
docker build --platform linux/amd64 -t resume-parser-worker:heartbeat .
docker run --rm --name resume-worker --stop-timeout 90 --env-file .env.worker resume-parser-worker:heartbeat
```

Create a private `.env.worker` from [.env.example](.env.example). Set `OPENAI_API_KEY`, a container-reachable `DATABASE_URL`, `QUEUE_MODE=vercel`, the API's `QUEUE_REGION` and a valid `VERCEL_OIDC_TOKEN`. For a long-lived deployment arrange credential refresh. The [.dockerignore](.dockerignore) allowlist excludes credentials and resumes from the build. Keep the API, database and broker running independently.

For database-only polling, use `QUEUE_MODE=local` in both processes and omit the Vercel token. Container loopback points to the container itself. Use a database service name or, on Docker Desktop, `host.docker.internal` for a reachable host service. The embedded development database binds only to loopback, and `npm run dev` already starts its own worker.

Use `docker stop resume-worker` to let active jobs finish. The 90-second shutdown allowance is separate from the 30-second crash recovery leases. See the [live recovery comparison](output/queue-recovery-heartbeat/README.md).

## API and recovery

- [The page](apps/web/app/page.js) generates a random secret for each upload. Send it as `X-Resume-Token` on both requests. The browser keeps the pending job ID and token in session storage so a refresh can resume polling. Treat the token as a bearer secret. Use HTTPS and restrict access to the upload endpoint before exposing it publicly.
- [Express](apps/api/src/server.js) accepts one multipart `file` on `POST /api/resumes` and returns HTTP 202 with `{ jobId, status }`. Reuse the same token and identical file if the response is lost. A different file with the same token returns 409.
- `GET /api/resumes/:jobId` returns `queued`, `processing`, `retrying`, `ready` with `resume`, or `failed` with `error` and `errorStatus`. A wrong token or an expired ID returns 404. `GET /api/health` checks the HTTP service.
- [PostgreSQL](apps/api/src/jobs.js) holds the private upload bytes and checkpoints. Only the job ID goes to [Vercel Queues](apps/api/src/queue.js). The [worker](apps/api/src/worker.js) claims a job, saves [the extracted text](parser/extract.py), saves [Luna's validated JSON](apps/api/src/parse.js), then commits the normalized result before acknowledging delivery.
- Temporary provider errors allow up to three attempts, with waits of 5 and 20 seconds or longer if requested by the provider. A crash after a saved checkpoint skips prior stages. A crash after OpenAI responds but before its JSON is saved can cause a second paid call. A lost acknowledgement after completion skips all parsing.
- In Vercel mode, a publish timeout returns 503. The worker looks for unsent jobs after 30 seconds and republishes with the job ID as the deduplication key. Pending jobs expire after 48 hours, allowing another publish after the first message's 24-hour lifetime.
- The worker claims a job for 30 seconds, renews it about every 10 seconds and checks ownership by renewing immediately before calling OpenAI. An expired owner cannot extend the claim or write a result. In Vercel mode the SDK independently renews 30-second message visibility. After a hard crash both timers must allow another worker to resume the job.
- Completion or failure clears the upload, extracted text and interim JSON. Results and errors expire 24 hours later. A running worker removes expired rows every minute. Apply your own retention policy to database backups.

## Verify

```powershell
npm.cmd test
npm.cmd run build
```

The tests use an isolated PostgreSQL cluster, synthetic uploads, the local Python parser and a mock OpenAI endpoint. The Vercel SDK test is optional. To include it, start a disposable local broker in a separate PowerShell window, away from the application directory.

```powershell
Set-Location (New-Item -ItemType Directory -Path (Join-Path $env:TEMP (New-Guid)))
Set-Content index.html 'Local queue test'
npx.cmd --yes vercel@69.10.0 dev --local --listen 127.0.0.1:3991 --queue-port 5792
```

In the project window, run the suite with the broker URL. Keep this broker exclusive to the test suite so another worker cannot consume its messages.

```powershell
$env:RESUME_TEST_VERCEL_QUEUE_URL = 'http://127.0.0.1:5792'
npm.cmd test
Remove-Item Env:RESUME_TEST_VERCEL_QUEUE_URL
```
