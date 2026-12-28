# Resume parser architecture and decisions

**Skillscapital | Engineering guide | 25 December 2026**

A resume arrives as a PDF or DOCX. The browser gets a job ID. A worker reads the document, asks GPT-6 Luna to organize its contents, normalizes skill names and saves a result. PostgreSQL remembers progress across failures. Vercel Queues delivers work in the selected deployment design.

**The performance target is 1,000 resumes in 10 minutes.** The project has demonstrated individual results and recovery after a controlled crash. Production throughput, availability and total cost remain open measurements.

**Contents**

- [01 What we decided](#01-what-we-decided)
- [02 Follow one resume](#02-follow-one-resume)
- [03 REST and the job contract](#03-rest-and-the-job-contract)
- [04 State changes and failure responses](#04-state-changes-and-failure-responses)
- [05 Read the document](#05-read-the-document)
- [06 Structure the resume with Luna](#06-structure-the-resume-with-luna)
- [07 What happened to skill assessment?](#07-what-happened-to-skill-assessment)
- [08 Skill normalization and search](#08-skill-normalization-and-search)
- [09 Before choosing a queue](#09-before-choosing-a-queue)
- [10 Choosing a delivery system](#10-choosing-a-delivery-system)
- [11 Queues, Workflows and Temporal](#11-queues-workflows-and-temporal)
- [12 What survives a failure](#12-what-survives-a-failure)
- [13 Who can retry a job?](#13-who-can-retry-a-job)
- [14 The worker crash we reproduced](#14-the-worker-crash-we-reproduced)
- [15 Where the time went](#15-where-the-time-went)
- [16 Model speed and fidelity](#16-model-speed-and-fidelity)
- [17 Can we finish 1,000 in 10 minutes?](#17-can-we-finish-1000-in-10-minutes)
- [18 Cost and resource decisions](#18-cost-and-resource-decisions)
- [19 How to judge the project](#19-how-to-judge-the-project)
- [20 Deployment choices](#20-deployment-choices)
- [21 What to optimize next](#21-what-to-optimize-next)
- [22 Verify and operate the system](#22-verify-and-operate-the-system)

## 01 What we decided

**The product today is a structured resume parser.** It answers “What did this resume say?” and “Which labels refer to the same skill?” A separate question, “How well can this person perform that skill?”, needs stronger evidence than a list of technologies.

| Decision | Choice in this snapshot | Why it matters |
|---|---|---|
| User interaction | REST upload, then status checks | Closing the connection after acceptance leaves a durable job. |
| Execution | A separate Node.js worker runs Python and calls OpenAI | The API can accept new work while previous files are processing. |
| Delivery | Vercel Queues in poll mode, or a PostgreSQL loop for development | The worker takes work when it has a free slot. Both paths share the same job rules. |
| Persistence | One PostgreSQL row per upload | Saves the bytes, progress and final result under a single job ID. |
| Model | GPT-6 Luna, reasoning set to none | Lowest observed median latency on the comparison PDF. Some details needed stronger prompt instructions. |
| Skills | Exact alias mapping in JavaScript | Predictable de-duplication without a second model request. |
| Deployment | Linux Docker worker verified locally | Hosted Vercel Daemons and private upload storage remain proposals. |

### How the design evolved

**Earlier report builder.** Multiple pipelines supported evidence review, partial assessments, more formats and optional fallbacks. A single request held the entire process together. Each new branch added a failure mode and extended the time a user might wait.

**Simplified synchronous parser.** One uploaded file produced one structured response. Removing report assembly and optional evidence calls made the model and parser straightforward to measure. A process crash could still lose work.

**Current asynchronous parser.** The API records the job before returning. A worker can resume saved work after an interruption. This adds storage, polling and operational costs. The strongest reason for the change was recovery and control over concurrent calls.

> **How to read the evidence.** “Measured” refers to a recorded experiment. “Implemented” describes code in this workspace. “Estimated” uses explicit assumptions. “Proposed” requires a future change. Earlier designs are reconstructed from the saved workflow map and project discussions, without a complete source history.

## 02 Follow one resume

**Follow the job ID.** The API accepts work, the queue delivers a reference, and PostgreSQL stores what happened. The worker owns document extraction and the paid call.

```text
Browser  ->  Express  ->  PostgreSQL      save file and job
             Express  ->  Vercel Queues   publish job ID only
Browser  <-  Express      HTTP 202 after confirmed publication

Worker   <-  poll queue and claim the job in PostgreSQL
Python   ->  text saved  ->  Luna JSON saved  ->  normalize
Worker   ->  commit ready result  ->  acknowledge delivery

Browser  ->  GET job status  ->  Express  ->  PostgreSQL
Browser  <-  ready + resume  ->  sections and JSON
```

### Where to find each part

| Code from the project root | Responsibility |
|---|---|
| [apps/web/app/page.js](apps/web/app/page.js) | File picker, upload token, polling, refresh recovery, result and JSON view. |
| [apps/web/next.config.mjs](apps/web/next.config.mjs) | Forwards API requests to Express. Local default is port 4000. |
| [apps/api/src/server.js](apps/api/src/server.js) | HTTP validation, job submission, publication and status lookup. |
| [apps/api/src/jobs.js](apps/api/src/jobs.js) | SQL schema, ownership, checkpoint writes, expiry and publication recovery. |
| [apps/api/src/queue.js](apps/api/src/queue.js) | Vercel SDK, receive, publication deadline and delayed redelivery. |
| [apps/api/src/worker.js](apps/api/src/worker.js) | Concurrent work slots, stage selection, retries and housekeeping. |
| [parser/extract.py](parser/extract.py) | Local PDF and DOCX reading. No external model request here. |
| [apps/api/src/parse.js](apps/api/src/parse.js) | Runs Python, validates text, invokes the Responses API and checks its output. |
| [apps/api/src/skills.js](apps/api/src/skills.js) | Maps spelling variants to display labels and keeps first occurrence order. |
| [scripts/local.mjs](scripts/local.mjs) | Development processes and isolated test databases. |

**Local branch.** With `QUEUE_MODE=local`, Express commits the job and returns 202. The worker asks PostgreSQL for due IDs directly. With `QUEUE_MODE=vercel`, both processes use the Vercel SDK. A local Vercel broker exercises that second path without proving hosted behavior.

## 03 REST and the job contract

**REST is still the public interface.** A queue answers a different question. REST lets a caller submit and retrieve a resource. The queue decides when a worker receives the work. The browser never needs a queue credential or the OpenAI key.

| Method and route | Request | Response |
|---|---|---|
| `GET /api/health` | No token | 200 with `{"status":"ok"}`. Only verifies that Express can respond. |
| `POST /api/resumes` | Multipart form, one `file`, upload token header | 202 with job ID and current status. A repeated submission can already be ready. |
| `GET /api/resumes/:jobId` | Job ID plus the same token header | 200 with status. A ready job includes `resume`. A failed job includes `error` and `errorStatus`. |

**Why keep Express?** It already handles multipart uploads, job status and Node SDK integration. Moving these routes to Next.js would remove one server but couple upload limits to web hosting. A Python API could share a warm reader, at the cost of moving validation and job ownership. Neither migration has a measured speed benefit.

### The caller's obligations

Generate a fresh, unpredictable `X-Resume-Token` per logical upload. The page uses `crypto.randomUUID()`. Express requires at least 32 characters. It stores a hash of the token and a separate hash of the file. The API sets `Cache-Control: no-store` for resume requests.

If the POST times out, reuse the **same token, same bytes and same normalized extension**. A new token means a new job, even for identical content. Reusing a token for another file returns 409. After expiry, the same token can create a new job.

### Example exchange with an illustrative ID

```json
{"jobId":"8cbab11e-df68-4e70-a89e-031282da52fd","status":"queued"}
```

The browser sends a GET for that job. A document failure can still produce an HTTP 200 lookup because the lookup succeeded. The client must inspect the job status.

```json
{
  "jobId": "8cbab11e-df68-4e70-a89e-031282da52fd",
  "status": "failed",
  "errorStatus": 422,
  "error": "Could not read the resume. Check its format and upload a readable copy."
}
```

> **Contract change.** Older clients that expect `200 {resume}` on POST must store the job ID and poll. The current route accepts no `pipeline`, `mode`, pasted text, multiple files, cancellation or manual retry command. Extracted text passes directly to the model inside the worker.

## 04 State changes and failure responses

### What a user sees

```text
idle -> uploading -> queued -> processing -> ready
uploading -> upload-retry -> uploading with the same token
processing -> retrying -> processing
processing -> failed
refresh -> checking -> current server status
poll error -> reconnecting -> current server status
```

**React owns the view.** The browser keeps a pending job ID and secret in session storage when available. It clears them when the job finishes. Refreshing the same tab can resume polling. Upload uncertainty before getting an ID relies on the current page retaining the file and token. Closing that tab or clearing storage can lose the ability to retrieve the result.

**PostgreSQL owns job status.** The five stored values are `queued`, `processing`, `retrying`, `ready` and `failed`. A crash can leave `processing` visible until another owner claims the row. A fast job can finish between polls. The UI may skip intermediate states.

### What failed and what to do

| Signal | Meaning and action |
|---|---|
| HTTP 400, 413 or 415 | Missing or short token, malformed upload, oversized file or unsupported extension. Correct the request before trying again. |
| HTTP 404 or 409 | Wrong token, unknown or expired job, or a token reused with different content. Check the original session or deliberately start a new upload. |
| HTTP 503 on publish, 500 or lost connection | Acceptance can be uncertain. A database row may already exist. Retry with the original token. |
| Job 422 | Unreadable or excessive text, parser limits or provider refusal. Check the source. Repeating the identical input is unlikely to help. |
| Job 502, 503 or 504 | Invalid provider output, unavailable parser, credentials, quota or timeout. Check the stored message and worker logs. Only classified transient errors retry automatically. |

**Polling.** The first status request is immediate. A 750 ms starting delay grows by 1.5 up to 4 seconds on active responses. Temporary failures double the delay up to 10 seconds. Upload timeout is 90 seconds and each GET has 10 seconds. These clocks are independent of worker leases.

**Why React state over XState?** One page tracks one active upload. An explicit machine becomes useful for multi-file progress, pause, cancellation or review. Restoring an actor may restart invoked work, so persistent job identity remains essential. [XState persistence](https://stately.ai/docs/xstate/v5/persistence)

## 05 Read the document

**The current reader extracts selectable text.** It accepts PDFs and DOCX files only. Node sends the upload bytes to a fresh Python subprocess through standard input and receives UTF-8 text on standard output. This keeps document parsing independent of the HTTP and model code.

| Input | What the reader does | Limit or failure mode |
|---|---|---|
| Text PDF | `pypdf` extracts pages. PDFium provides fallback on an extraction exception and text geometry. | Encrypted PDFs and documents with more than 100 pages are rejected. |
| Two-column PDF | Looks for a persistent gap between populated columns. Reads left then right when the character inventory remains unchanged. | A heuristic can still order content incorrectly. Spot-check roles, dates and headings. |
| Mixed PDF | Joins pages with available text, leaving image-only pages out. | A ready result can omit whole pages. There is no current page coverage indicator. |
| Image-only scan | No text leads to a failed job, usually 422 before OpenAI. | The current code has no OCR dependency. The scanned demo is a negative test. |
| DOCX | Reads headers, body, tables, text boxes, links and footers through the document XML. | Rejects archives with over 100 MiB total declared uncompressed size. Images have no OCR. |

### Why narrow the input surface?

The earlier design had more formats, local OCR and an optional Tika service. Each extra reader added its own failure modes, tests and deployment dependencies. The current scope concentrates on two common formats. The cost is reduced coverage, especially for scanned resumes. No measured improvement can be attributed to removing OCR from a text-only benchmark.

### Safeguards and gaps

Express accepts one nonempty file up to **10 MiB** using the filename extension. The Python process has a 30-second deadline and a 2 MiB output buffer. Node removes null bytes, rejects blank results and caps the extracted string at 80,000 JavaScript string units. Format checks alone cannot establish file safety.

**Next proposal.** Report total pages and pages with usable text, then warn on gaps. Add an isolated OCR fallback only if the observed share of scans justifies its latency, memory and quality cost. Test partial documents separately from fully empty ones.

Source files include [the Python reader](parser/extract.py), [dependency list](pyproject.toml) and [mixed-page tests](tests/test_resume_api.py).

## 06 Structure the resume with Luna

**One successful first attempt normally makes one model request.** The worker sends extracted text to the OpenAI Responses API through the Node SDK. It asks for a structured resume, validates the result and saves it before touching the skill array. This is the single largest measured source of latency in the original request.

### The current output contract

| Field | Shape and interpretation |
|---|---|
| `fullName`, `email`, `phone` | Each is a string or null. Missing scalar values stay null. |
| `skills` | Array of explicitly mentioned skill strings. The JavaScript normalizer runs after validation. |
| `experience` | Employer, title and dates, each nullable, plus a list of highlights. Dates remain source strings. |
| `projects` | Name, dates, highlights and setting. Allowed settings are professional, personal, academic and unknown. |
| `education` | Institution and qualification. The prompt asks to keep a stated graduation year in the qualification. |
| `certifications` | Name and date for each certification. Missing lists use empty arrays. |

### Why this model configuration?

The [model adapter](apps/api/src/parse.js) defaults to `gpt-6-luna` with reasoning effort `none`. An `OPENAI_MODEL` override uses that model's default settings unless the identifier is exactly the Luna default. The app does not set a temperature. The SDK generates a structured output format from Zod, then the app checks completion and validates the parsed object again.

The instructions treat resume text as source data, request explicit facts and preserve the original work and project highlights, including attribution, scope and duration. That change followed specific omissions measured in the model trials in section 16. Valid JSON still needs factual review.

### What this saves and what it cannot prove

A separate classifier, evidence verifier or assessment model would add another dependency and potentially another billable call. The current name-cleanup step needs none. The worker owns transient retries. The OpenAI client has zero automatic retries, a 30-second timeout and an outer 45-second abort signal.

> **Privacy boundary.** The file stays in our storage, while extracted text including contact details goes to the model provider. The request sets `store: false`. This setting alone does not establish end-to-end deletion or a zero-retention agreement.

## 07 What happened to skill assessment?

**Historical design.** The earlier radio button selected a candidate report pipeline. Its goal was to separate a skill mentioned in passing from work supported by evidence. It is recorded in the [earlier workflow map](../resume-state-workflow.html). That map predates the current routes.

### How the earlier pipeline worked

| Step | Earlier behavior and purpose |
|---|---|
| Select pipeline | `POST /api/v1/candidate-reports` accepted a file and optional pipeline. The UI favored assessment. The API defaulted to direct extraction. |
| Extract facts | The direct path produced basic resume facts. The old `POST /api/resumes` also had separate text and structured modes. |
| Collect observations | Under 3,000 characters, one model operation requested facts and observations. Longer text first produced a skill inventory and then up to eight concurrent batches. |
| Ground evidence | Match quoted text back to the source. Keep claims, learning, credentials, negation, team context and demonstrated use distinct. Unsupported quotes received no credit. |
| Verify and aggregate | Flagged claims could trigger a targeted model check. Rules combined detail, attribution and verification. Overlapping approved months were counted once. |
| Return partial work | Missing batches, verification gaps or timeout recovery could produce HTTP 200 with a partial assessment. A skill could remain unknown. |

### Why the scope changed

The immediate problem was redundant labels in a parsed resume. An assessment pipeline answered a broader question and made response time depend on resume length, batch count and verification. The project kept structured extraction and deterministic label cleanup. It removed the optional assessment branch from the active interface.

**Example from Maya's PDF.** “Our team migrated the checkout infrastructure to AWS.” The current parser may list AWS and preserve the sentence. It cannot establish that Maya led the migration, how long she used AWS or whether she is an expert. Similarly, editing a few React components supports a narrow statement about scope.

> **Current capability.** No active assessment endpoint, proficiency score, confidence, verified years of use, evidence locator or skill radio button appears in the current code. The old report is design history. Any future assessment needs its own evidence contract, review and evaluation.

## 08 Skill normalization and search

**Normalize spelling first.** A skill name can be written several ways. A technology can also be related to a different technology. These are two different data problems.

### What runs on every successful job

[skills.js](apps/api/src/skills.js) trims whitespace, collapses repeated spaces, drops blank entries and looks up the entire label without regard to case. The first canonical occurrence wins. Unknown labels keep their first cleaned spelling. Order is preserved. The current table has 14 canonical families.

| Incoming labels | Displayed output | Reason |
|---|---|---|
| ReactJS, React.js, React JS | React | Explicit aliases in one family. |
| React, NextJS, next.js, React Native | React, Next.js, React Native | Related technologies remain distinct. Next.js alone never adds React. |
| JS, ECMAScript, Java | JavaScript, Java | The mapping groups JS and ECMAScript by project convention. Java remains separate. |
| C, C++, C#, CSharp | C, C++, C# | Whole labels protect meaningful punctuation. |
| Postgres, postgresql, k8s | PostgreSQL, Kubernetes | Known abbreviations have one preferred spelling. |
| Custom Tool, custom tool | Custom Tool | Case-insensitive duplicate removal also works on unknowns. |

The [regression fixture](tests/test_resume_api.py) supplies 22 entries including one blank and expects 12 distinct labels with one provider request. That measures behavior on constructed examples. Real-world precision and recall remain unmeasured. Short forms like “TS” and “JS” can be ambiguous outside software resumes.

### When a more advanced approach would help

| Need | Approach and reason to defer |
|---|---|
| New spelling variants | Expand the reviewed alias map and add regression pairs. Fuzzy matches should suggest candidates before automatic merging. |
| Find relevant experience phrased differently | Semantic search over supporting passages, evaluated against judged queries. Embedding similarity does not establish equivalence. |
| Explore related tools | A curated graph can record “built on” or “used with” separately from “alias of”. Add it when those relationships power a real filter or explanation. |
| Verify proficiency | Store attributable quotes and role dates, show unknowns and allow review. A normalized label by itself is insufficient. |

**Release check.** Evaluate false merges, missed aliases and unsupported additions separately. Preserve original labels in an approved evaluation set so a mapping change can be audited without rerunning the model.

## 09 Before choosing a queue

**Start with what must survive.** A caller may disconnect, the API may restart, a worker may crash and the provider may slow down. A viable design keeps accepted input accessible, prevents conflicting writes, bounds model calls and tells the user what happened.

| Option | Speed and operating cost | Recovery and decision |
|---|---|---|
| One synchronous REST request | Few moving parts. Good for small interactive experiments. Every request stays open during parsing and provider latency. | Connection failure leaves an uncertain result. Bursts become concurrent provider calls unless carefully limited. Retained as a historical baseline. |
| Fire-and-forget in the API process | Fast acknowledgement with little infrastructure. Shares API memory and process lifetime. | In-memory tasks can vanish on restart. Returning 202 alone does not make work durable. |
| Scheduled or cron scan | Simple periodic database scan. A one-minute schedule adds up to roughly one minute of waiting before a scan under ideal conditions. | The database must track claims and retries. Vercel cron failures do not automatically retry. Useful for cleanup and reconciliation. |
| SQLite plus Python | A single file and a task library such as SqliteHuey are easy to run on one durable host. | One writer at a time. A shared, reliable file becomes awkward across independently deployed replicas. Useful for a laptop or one-host prototype. |
| PostgreSQL job table | Uses existing storage. No separate broker. Poll frequency trades latency for database work. | This is our local development implementation. We own locking, retries, monitoring and cleanup. A reasonable small-deployment option. |

### Naming the alternatives accurately

“PyBoss” most likely referred to **pg-boss**, a Node.js PostgreSQL job library. SQLite is a database engine. **Huey** is one concrete Python queue option using SQLite, and **Procrastinate** is a Python option using PostgreSQL. The historical record does not pin down the exact Python package. These are comparisons, not installed dependencies.

### Why keep polling in the browser?

A short status GET works after a refresh and is easy to debug. Server-sent events could reduce repeated requests if many tabs wait. WebSockets would add connection management for little benefit until bidirectional controls matter. Either still needs a durable job record.

References include [Vercel cron behavior](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs), [SQLite concurrency](https://sqlite.org/whentouse.html), [Huey's SQLite backend](https://huey.readthedocs.io/en/latest/api.html#SqliteHuey) and [Procrastinate](https://procrastinate.readthedocs.io/en/stable/).

## 10 Choosing a delivery system

**We chose Vercel Queues in poll mode for deployment.** A managed topic holds only IDs. Our Node worker pulls work when a slot is available, uses the existing Python reader and stores results in PostgreSQL. The same worker can run outside Vercel with valid credentials and matching region.

| Candidate | What it buys | What we would operate or change |
|---|---|---|
| [pg-boss](https://github.com/timgit/pg-boss) | PostgreSQL-backed jobs from Node, retries and scheduling. Can place enqueue and business data in one transaction with proper integration. | Workers, database capacity, connection pool and queue indexes. Strongest alternative if PostgreSQL already has headroom. |
| [Vercel Queues](https://vercel.com/docs/queues/concepts) | Managed retention, re-delivery and consumer groups. Existing Node poll worker fits. | Two systems must agree on publication. Manage credentials, polling cost, concurrency and checkpoints. Selected for managed delivery and Vercel fit. |
| [BullMQ with Redis](https://docs.bullmq.io/) | A specialized queue, fast dispatch and configurable retries. | Another stateful system. Persistence, failover and memory configuration affect recovery. Revisit with an established Redis platform. |
| [RabbitMQ](https://www.rabbitmq.com/docs/confirms) or [Celery](https://docs.celeryq.dev/en/stable/getting-started/introduction.html) | RabbitMQ supports routing and acknowledgements. Celery offers a Python task framework over a broker. | Broker durability and worker policy need explicit configuration. Celery would shift more orchestration into Python. Attractive for an existing messaging platform. |
| [Amazon SQS](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html) | Managed queues and visibility timeouts. Natural for AWS-hosted workers. | Another cloud identity, deployment and monitoring path. Revisit if the rest of the service moves to AWS. |
| [Oracle AQ or TxEventQ](https://docs.oracle.com/en/database/oracle/oracle-database/26/adque/aq-introduction.html) | Database-integrated messaging inside an Oracle estate. | Adds a database platform and operational expertise this project does not currently use. |

### What would reverse this choice?

**Why poll instead of push?** A push trigger can start a function when a message arrives and reduce idle polling. Our worker already controls simultaneous Python subprocesses and model calls. Polling lets that process take one item per free slot. It costs idle requests and makes us responsible for running enough replicas.

Choose pg-boss first if the team prefers a single transactional store, has idle PostgreSQL capacity and sees low sustained demand. Keep Vercel Queues if managed delivery, independent consumers and the Vercel deployment path justify the extra service. A poll worker still needs a host in both cases.

> **Evidence limit.** These are engineering trade-offs. We have no head-to-head hosted latency, resource or total-cost benchmark. A large burst alone does not demonstrate that one broker is faster.

## 11 Queues, Workflows and Temporal

**The question is how much work the system must remember.** A queue can deliver a job again. A workflow engine can replay decisions and reuse recorded step outputs. A saved step still needs to describe exactly which side effects succeeded.

| Design | What survives a crash | Where this resume would resume |
|---|---|---|
| Vercel Queues and our database | The queue retains the message within its lifetime. PostgreSQL holds the job, its owner and checkpoints. | Handler starts again, checks saved JSON and skips Luna. Without that code it could start from the beginning. |
| Vercel Workflows | The runtime keeps an event log including completed steps and their outputs. | If extraction, Luna and saving are separate steps, recorded Luna output can feed a retried save. One combined step provides less granularity. |
| Temporal | The Temporal service persists event history. Workers replay workflow logic and run activities with timeout and retry policies. | A recorded model activity can be reused. A failed save activity retries when allowed. Long activities can report progress via heartbeats. |

### Why the recommendation changed

Vercel Workflows initially looked appealing because avoiding another paid call matters. After simplifying to one model operation and one cheap normalization, the team favored a small queue consumer with explicit checkpoints. The price of that decision is visible in the SQL claim logic, publication recovery and failure tests.

**When to revisit Workflows.** If extraction, evidence review, verification and notifications become separately billable or independently retried steps, compare the cost of maintaining our own state transitions with managed step history. Plan where sensitive step inputs and outputs persist.

**When to revisit Temporal.** If several services must coordinate days-long reviews, cancellation, external approvals and versioned retries across languages or clouds, durable history becomes more valuable. Budget for SDK adoption, compatible worker releases and Temporal Cloud or a self-managed service.

> **All three have the same external-call gap.** If a provider finishes before the caller records the result, recovery may send the request again. Application-level deduplication protects our rows. It cannot guarantee a single external bill.

See [Vercel poll mode](https://vercel.com/docs/queues/poll-mode), [Workflows replay](https://vercel.com/docs/workflows/concepts), [Temporal event history](https://docs.temporal.io/encyclopedia/event-history) and [activity timeouts](https://docs.temporal.io/encyclopedia/detecting-activity-failures).

## 12 What survives a failure

**A job is one row in `resume_jobs`.** The database is the source of truth for the browser, for the worker deciding which step to run, and for recovery when the publish request is uncertain. A queue message contains only `{jobId}`.

| Fields | Why they exist |
|---|---|
| `id`, `token_hash`, `source_hash`, `extension` | Identify one logical upload, restrict status access and reject changed content under the same token. |
| `source`, `extracted_text`, `structured` | Original bytes in a PostgreSQL binary column, extracted text and validated model JSON. These are progressively reusable checkpoints. |
| `status`, `attempt`, `available_at` | Track progress, count claims up to the retry limit and delay the next eligible attempt. |
| `owner`, `lease_until` | A unique owner ID and an expiry time protect writes from a stale worker. |
| `published_at`, `publish_after` | Track successful publication and when the worker should try to publish again. |
| `resume`, `error`, `error_status`, `expires_at` | Final result or failure and the time access ends. Completion clears interim bytes, text and JSON. |

### What if the database succeeds but publishing fails?

The API commits the row first. It publishes to `resume-jobs` using the job ID as the idempotency key. A successful publish updates the database. After five seconds without confirmation, the API can return 503 even if the broker did receive the message. The same ID makes another publish safer.

The row doubles as an outbox, a durable list of work that still needs sending. A maintenance loop checks about once a second when idle, taking one due row at a time. The first recovery attempt becomes eligible 30 seconds after creation. A failed publishing claim becomes eligible again after 30 seconds. A healthy API cannot compensate for all workers being offline indefinitely.

### Three different expiration clocks

**24 h message lifetime.** We use the Vercel default. The broker can retain a message after acknowledgement. The consumer group tracks delivery separately. The maintenance loop schedules another publish after 24 hours for unfinished jobs.

**48 h pending lifetime.** An unfinished database record eventually expires, even after an extended outage. **24 h terminal lifetime.** A ready or failed job gets a new 24-hour window. Reads exclude expired rows immediately. A running worker attempts cleanup every minute. Backups have their own lifecycle.

References include [job SQL](apps/api/src/jobs.js), [publication logic](apps/api/src/queue.js) and [Vercel retention](https://vercel.com/docs/queues/concepts).

## 13 Who can retry a job?

**A lease grants temporary ownership.** Queue visibility and the PostgreSQL claim each last 30 seconds. The Vercel SDK renews visibility. The worker renews the database claim about every 10 seconds and immediately before calling Luna. If renewal fails, the worker stops advancing the job. Both protections must clear before a replacement can claim a redelivery.

The worker uses a conditional PostgreSQL update with `FOR UPDATE SKIP LOCKED`. Only one eligible claim succeeds. Every later write checks the current owner, the job status, expiry and remaining lease. This avoids holding a database transaction open during the model request. A duplicate delivery gets deferred if work is active or acknowledged if already terminal.

| Situation | Next action |
|---|---|
| No saved text | Read the original file, persist text and proceed to Luna. |
| Text saved, JSON absent | Skip Python. Request a structured resume. If a previous reply was lost, the provider may receive a second call. |
| Validated JSON saved | Skip both Python and Luna. Normalize skills, commit ready and clear intermediate data. |
| Final save succeeded, acknowledgement lost | The next delivery finds a terminal job and acknowledges it immediately. No model call. |
| Temporary provider failure | Persist `retrying`. Wait 5 seconds, then 20 seconds. Honor a longer valid provider delay within the retry policy. Stop after three attempts. |
| Bad file, refusal, invalid output, credentials or insufficient quota | Save a failed status and clear temporary data. The user may need a new file or the operator may need to fix configuration. |
| Process disappears or database fails mid-write | No reliable success acknowledgement. Retry after ownership expires and inspect the last committed checkpoint. |

### Retries have different owners

The worker classifies timeouts, network failures, HTTP 408, 409, temporary 429 and server errors as candidates for retry. An excessive delay of a day or more ends that retry path. A broker delivery count differs from a processing attempt. Duplicate messages may arrive without gaining ownership.

The [worker](apps/api/src/worker.js) backs off for five seconds after unexpected loop errors. On `SIGTERM` or `SIGINT` it signals polling loops to stop and awaits active work before closing the pool. The hosting platform must grant enough shutdown time. A forced kill bypasses that exit path.

> **Operational gap.** A terminal failed row is the current failure record. There is no separate dead-letter queue or operator replay endpoint. Capture failure counts before cleanup. Preserve the distinction between a provider retry and a brand-new user upload.

## 14 The worker crash we reproduced

**Original 90-second configuration.** Three PDFs, one worker slot, the local Vercel broker and live Luna calls. We stopped the worker after the second JSON checkpoint, leaving PostgreSQL and the broker online. The tables below record the baseline.

| Seconds from first acceptance | Observed event |
|---|---|
| 0.000 to 1.656 | Maya, Jordan and Samir each received HTTP 202. All three jobs were queued before the first worker started. |
| 5.952 | Maya's final result was saved and the delivery was acknowledged immediately afterward. |
| 7.477 | Jordan's validated JSON was saved. The model request had succeeded. |
| 7.517 | The worker was killed 40 ms later. Maya was ready, Jordan was processing and Samir was queued. |
| 13.588 | Replacement worker started after 6.071 seconds offline. Jordan's original claim still had about 84 seconds left. |
| 17.750 | Samir was ready. The replacement worker had capacity to process other jobs during Jordan's wait. |
| 98.172 to 98.177 | Jordan was redelivered, claimed with both checkpoints, marked ready and acknowledged. |

### Did the restart trigger another paid request?

| Resume | Worker claims | OpenAI calls | What the trace proves |
|---|---|---|---|
| [Maya Rao](output/queue-recovery/01-maya-rao-professional.png) | 1 | 1 | Completed before the forced stop. |
| [Jordan Lee](output/queue-recovery/02-jordan-lee-independent-project.png) | 2 | 1 | Second claim reused saved JSON. No second model request. |
| [Samir Das](output/queue-recovery/03-samir-das-overlapping-experience.png) | 1 | 1 | Started after restart with no work lost. |

**Before and after.** Jordan took 90.659 s from kill to ready and 84.588 s from restart to ready. The [Docker repeat](output/queue-recovery-heartbeat/README.md) took **28.301 s** and **22.301 s**, respectively. The second claim to final save took 2 ms originally and 1 ms in the repeat. Each run used one model request per resume.

**Limits of this demonstration.** The result covers a crash after the database write. It does not cover an unrecorded provider response, total database loss or a hosted outage. The separate lost-acknowledgement test exercises a later failure point. [Raw event trace](output/queue-recovery/events.jsonl) and [worker tests](tests/test_resume_worker.js).

## 15 Where the time went

**Baseline measurement.** A single local production Next.js and Chromium run submitted the 2,108-byte Maya PDF to a fresh synchronous API. The model was GPT-6.1 Terra with medium reasoning. The browser showed the result in 6,353.7 ms. The timer began at submit, excluding page load and file selection.

| Stage | Elapsed | What it tells us |
|---|---|---|
| OpenAI including SDK and network | 5,924.81 ms | 93.25% of total latency. Best first place to investigate. |
| Python document stage | 416.83 ms | About 6.56%. Imports alone accounted for 309.60 ms. |
| Browser form and proxy residual | 5.71 ms | Form handling plus estimated local network and forwarding time. |
| Express upload checks | 3.73 ms | Small on this tiny local file. Larger remote uploads will differ. |
| Validation and normalization | 0.22 ms | Skill cleanup alone took about 0.088 ms. |
| JSON send and browser rendering | 2.40 ms | Time through initial DOM update. |

The provider processing header reported 4,542 ms. Network, SDK and other waiting contribute to the larger observed model stage. The gap cannot be attributed exclusively to networking. The request used 410 input and 270 output tokens, including 73 reasoning tokens. [Single-upload trace](output/benchmarks/single-resume-20261224-235130.json).

### How much could a warm Python reader save?

A separate local check on the current reader alternated the Maya PDF and a small synthetic DOCX. Each case used five fresh interpreter launches and five warm calls in the same interpreter after warmup. File bytes were already in memory. The returned text matched across runs.

| Document | Fresh median | Warm median | Observed difference |
|---|---|---|---|
| PDF, 488 characters | 324.265 ms | 2.872 ms | 321.393 ms |
| DOCX, 34 characters | 263.293 ms | 5.964 ms | 257.329 ms |

**Proposed only.** Reusing an interpreter could save startup work. A real pool adds communication, memory, process recycling and isolation concerns. The worker currently starts Python per document. Containerizing that worker alone will not remove interpreter startup. [Parser-only measurements](output/benchmarks/parser-only-20261225.json).

## 16 Model speed and fidelity

**Measured on one PDF across nine live requests.** Three trials per setting rotated through the same resume, instructions, schema and normalization. Each trial used a fresh local API process. All succeeded on the first attempt. This experiment predates the final prompt edits and the queued design.

| Model and reasoning | Median model stage | Median submit to display | Display range |
|---|---|---|---|
| GPT-6.1 Terra, low | 3.818 s | 4.181 s | 3.126 to 5.753 s |
| GPT-6.1 Terra, none | 3.011 s | 3.403 s | 3.362 to 4.991 s |
| GPT-6 Luna, none | 1.179 s | 1.572 s | 1.446 to 1.575 s |

### What improved

**Terra low to none.** Display time fell 18.6% on the medians. **Terra none to Luna none.** The model stage fell 60.8% and display time fell 53.8%, a difference of 1.830 seconds. **Terra low to Luna none.** Display time fell 62.4%. Each percentage is the difference divided by the baseline for that comparison.

The earlier 6.354-second medium run is a single observation. It is unsuitable as the control for a repeatable percentage claim. The later queued smoke run accepted one upload in 0.33 seconds and displayed it after a refresh in about 5.91 seconds. That comparison uses a different path and measures user experience, including polling.

### What the model lost

All nine responses captured the name, email, five skills, employer, title, dates and degree. Counts below show explicit retention in three attempts per setting. Omissions can change how a reviewer interprets seniority and ownership.

| Detail checked against Maya's resume | Terra low | Terra none | Luna none |
|---|---|---|---|
| AWS work attributed to the team | 3/3 | 3/3 | 2/3 |
| Graduation year | 3/3 | 2/3 | 3/3 |
| Limited React scope, “a few” | 1/3 | 0/3 | 0/3 |
| Duration phrase, “throughout this role” | 0/3 | 0/3 | 0/3 |

**Decision.** Keep Luna for its observed latency and request verbatim highlights, attribution, scope, duration and graduation year. A later spot check preserved these details. Repeat the comparison on a labeled corpus before claiming equal quality. [All nine trials and outputs](output/benchmarks/model-comparison-20261225-002417.json).

## 17 Can we finish 1,000 in 10 minutes?

**Capacity target, still unverified.** To clear 1,000 acceptable resumes in 600 seconds, the system needs at least 100 successful completions per minute, or about 1.67 per second on average. Meeting this average is necessary. A few very slow jobs can still miss the deadline.

### Convert service time to active work slots

A slot processes one job at a time. The current default is two slots per process. For a first estimate, multiply the required completions per second by average seconds occupying a slot, then round up. Use worker time from claim to terminal write, excluding time already waiting for a slot.

| Assumed mean work per job | Ideal minimum slots | Two-slot workers | Ideal time with eight slots |
|---|---|---|---|
| 2 s | 4 | 2 | 250 s, about 4 min 10 s |
| 4 s | 7 | 4 | 500 s, about 8 min 20 s |
| 6 s | 10 | 5 | 750 s, about 12 min 30 s |
| 10 s | 17 | 9 | 1,250 s, about 20 min 50 s |

The four-second example is an assumption, not a measured average. Eight slots give 100 seconds of theoretical slack. In that same example a single default two-slot process takes roughly 2,000 seconds. Real service time grows with contention, document size, provider response, failures and unavailable workers.

### What can invalidate the estimate?

**Provider capacity.** One successful request per resume needs at least 100 requests per minute. If 5% need one additional request, plan for 105 on average. The three historical Luna runs each used 551 total tokens. At 100 similar calls per minute that is about 55,100 observed usage tokens per minute. Provider rate-limit accounting and longer inputs can require more headroom.

**Database and upload traffic.** At the 10 MiB limit, 1,000 simultaneous source files represent up to 9.77 GiB of raw bytes before database overhead. Express buffers each upload. Limit concurrent ingress separately from worker concurrency.

**Deadline definition.** Track both first upload to last visible result and durable acceptance to last ready write. Count invalid documents, failures, missing jobs and successful results separately. No burst load test was requested or performed.

## 18 Cost and resource decisions

**Judge total cost per successful resume.** Include model usage, retries, compute, queue operations, storage, database capacity, network, monitoring and engineering time. A cheaper message can still produce a more expensive system if workers spend time idle or repeat paid requests.

| Cost driver | pg-boss option | Selected Vercel Queues option |
|---|---|---|
| Common baseline | Worker hosting, model calls, database, uploads, result reads and retention | Same baseline. Queues do not host our polling worker. |
| Queue work | Database CPU, I/O, indexes, connections, maintenance and extra storage for jobs | Regional operation charges, polling, acknowledgements and lease changes. Database still holds checkpoints. |
| Empty queue | Database queries compete with application reads | Each idle slot currently polls every two seconds. Worker maintenance also checks PostgreSQL. |
| Reliability work | Can use one database transaction for job and input. Database outage blocks both. | Broker can retain a backlog independently. We maintain a publication recovery path for two systems. |
| Best economic case | Spare database capacity, low operational overhead, limited traffic | Team values managed message delivery and wants broker load separate from application SQL. |

### A worked estimate, excluding infrastructure

The posted Vercel rates are region dependent. A small send with a deduplication key counts twice. A simple job then uses a receive and an acknowledgement. For 1,000 small jobs, that is about **4,000 units** before idle checks, extra deliveries, renewals and retries. At $0.60 to $0.96 per million operations, the example is $0.0024 to $0.00384 at list rates, before allowances. This excludes every non-queue cost. Check [current pricing and limits](https://vercel.com/docs/queues/pricing).

**Idle polling can dominate.** Two empty slots polling once every two seconds produce roughly 86,400 receive requests per day, or 2.59 million over 30 days ignoring network time. Measure actual usage before changing the interval. Longer pauses trade lower idle cost for slower pickup.

### How to compare providers fairly

Run the same workload, placement, worker count and retry policy. First replay identical provider delays, then validate a small live sample. Compare monthly idle cost, marginal cost per 1,000 successes, oldest job age, database utilization and lost work under failure. We have no production invoice or equivalent pg-boss run. No total-cost winner has been demonstrated.

## 19 How to judge the project

**Proposed scorecard.** Agree on the measurement window, input mix and definitions before setting release thresholds. The ten-minute burst goal comes from the project. The other measures below are proposed operating criteria. Small experiments cannot establish production percentiles.

| Parameter | How to measure | What we know and what is missing |
|---|---|---|
| Responsiveness | Upload start to 202. Report p50, p95 and p99 by file size. | One browser observation of 0.33 s. No sustained or hosted distribution. |
| End-to-end speed | Submit to displayed result, plus acceptance to database ready. | Historical model medians and one queued smoke run. Measure polling lag separately. |
| Throughput and queue health | Successful completions per minute, backlog, age of oldest due job, last completion. | Target 100 successes per minute on average. Burst target outstanding. |
| Reliability | Accepted jobs accounted for as ready, failed, pending or expired. Track job age and lost IDs. | Three out of three finished in the crash run. Follow failures beyond retention using redacted counters. |
| Recovery | Kill to new claim, new claim to completion and time to clear backlog. | Jordan improved from 90.659 s to 28.301 s. Repeat at other crash points. |
| Paid duplication | Count requests per ID and distinguish provider failures from repeated successful calls. | Three jobs, three calls. The unsaved-response window remains open. |
| Extraction quality | Field correctness, attribution, preserved qualifiers, missing pages and unsupported skills. | One comparison PDF. Add labeled short, long, mixed, multilingual and multi-column examples. |
| Resources and cost | CPU seconds, peak memory per slot, database writes, storage, token counts and cost per success. | Current timings identify the model as the largest historical stage. Resource curves and invoices are missing. |
| Privacy and maintainability | Wrong-token access, deletion lag, secret leakage tests, deployment rollback and recovery runbooks. | Token checks and expiry exist. Production access controls and operational rehearsals remain. |

### Minimum useful instrumentation

Log a non-secret correlation ID, attempt, stage, timestamps, queue mode, model, prompt version, token counts, error category and checkpoint reuse. Never log the upload token, API key, full resume or provider input. Store enough aggregate history to detect an outage after job rows expire.

**Interpretation.** The median describes typical behavior. The 95th percentile describes a slower user. The last completion and the number of successful results by the deadline decide whether a whole burst met its goal.

## 20 Deployment choices

**Verified locally.** The [Docker worker](Dockerfile) runs separately from the API and stores progress in PostgreSQL. The [README](README.md) covers runtime configuration. The proposed hosted deployment below adds private upload storage.

```text
Next.js  ->  Express API  ->  PostgreSQL job + private file reference
Browser  ->  private upload storage              |
Express  ->  Vercel Queues  ->  Docker worker  ->  Luna
                                  |
                            saved job result
```

### What needs to change before deployment?

| Layer | Plan and constraints |
|---|---|
| Web and API | Define routing in [Vercel Services](https://vercel.com/docs/services). Replace the local loopback rewrite in hosted environments. Validate the Express entry point, port and host. Keep secrets server-side. |
| Uploads | Current bytes are in PostgreSQL. For private Blob, authorize direct uploads, validate ownership and size, save a file reference, then queue the ID. Delete abandoned objects and protect retries. |
| Worker image | Built and tested on Linux amd64 with Node 24, Python 3.13 and locked npm and uv dependencies. The process runs as UID 10001. The build excludes credentials and local data. |
| Worker host | [Vercel Daemons](https://vercel.com/docs/daemons) run continuously and pull jobs. Configure instance count, graceful shutdown and health checks. An external container host can run the same poll worker. |
| Database | Use persistent managed PostgreSQL, connection limits, migrations and tested restores. Keep API, worker and queue regions close. Isolate development, preview and production data. |

### Two deployment traps

**File size.** Vercel Functions default to 4.5 MB requests. The 20 MiB beta requires eligible Node, Python or Bun functions, Fluid compute, Performance memory on Pro or Enterprise and an environment opt-in. Private [direct Blob uploads](https://vercel.com/docs/vercel-blob/client-upload) avoid sending 10 MiB files through a function. [Function limits](https://vercel.com/docs/functions/limitations).

**Idle workers.** Daemons are in public beta. They use provisioned memory while idle, have configured instance counts without autoscaling and do not run in ordinary Preview environments. Their default shutdown grace is 30 seconds. Test a longer grace against active requests and verify rotating queue credentials. [Daemon limits](https://vercel.com/docs/daemons/limits).

Docker Compose can coordinate local development. [Hosted routing and worker lifecycles](https://vercel.com/i/can-you-run-docker-compose-on-vercel) require separate configuration. Containerization improves reproducibility and leaves the job lease and inference latency unchanged.

## 21 What to optimize next

**Order of work proposed for review.** Preserve the current regression suite and crash trace. Change one behavior at a time. Write down the before and after conditions so different model prompts, network paths and polling intervals do not get mistaken for improvements.

### 1. Verify the shorter leases in production

**Implemented locally.** The 30-second queue and database leases replace the old 90-second settings. The shorter timers let another worker resume sooner. Periodic renewal keeps a healthy worker in control on a long job. Each renewal adds a database write. Monitor write load and renewal failures as concurrency increases.

**Measured.** After a forced Docker kill, Jordan reached ready in 28.301 seconds, a reduction of 62.358 seconds (68.8%). The replacement ran Samir while waiting. Jordan retained both checkpoints. The [event trace](output/queue-recovery-heartbeat/events.jsonl) shows three successful Luna calls for three PDFs.

**Separate heartbeat check.** Live calls finished in under four seconds each. A [34-second simulated call](output/queue-recovery-heartbeat/long-job.jsonl) confirmed renewal at 10, 20 and 30 seconds. A competing delivery at 32 seconds deferred. Repeat on hosted infrastructure, including a crash during a model call, before promising a recovery time.

### 2. Keep the most valuable checkpoint

The separate JSON write lets a later worker skip an expensive call. Combining JSON persistence and final normalization into a single write could save a database round trip, but it also postpones the first durable copy. In Jordan's case normalization and saving took only 2 ms after reclaiming. Keep the checkpoint until measured write pressure justifies a different design.

### 3. Reduce overhead where it is measured

| Candidate | Experiment | Reject or revise if |
|---|---|---|
| Reuse Python processes | Compare fresh and bounded warm pools, including memory, timeouts and worker recycling. | Memory grows, isolation is weaker or end-to-end improvement is negligible. |
| Tune polling | Compare fixed and adaptive idle backoff with a cap and random variation. Measure first-job pickup and idle operations. | Savings come at the expense of the batch deadline. |
| Protect result fidelity | Re-run the new prompt on labeled resumes. Track omissions, unsupported claims and skill merges. | A faster output materially reduces attribution or completeness. |
| Add capacity | Increase slots gradually with realistic document sizes and controlled provider limits. | Rate-limit retries, database waits or memory pressure increase faster than throughput. |

**Production prerequisite.** Before public exposure, authenticate uploaders, restrict rates and storage, secure transport, isolate parsing, review retention and test recovery with the hosted queue. The per-upload token alone cannot control who can create billable work.

## 22 Verify and operate the system

### Reproduce the current behavior

Use Node.js 24, Python 3.12 or newer and uv. Start from the project root. The [README](README.md) covers setup and isolated Vercel broker testing. Configure runtime secrets using the [environment template](.env.example). Ordinary browser uploads can incur live provider charges.

```powershell
npm.cmd ci
uv sync --locked
npm.cmd test
npm.cmd run build
npm.cmd run dev
```

The development command starts the web app, Express and a worker. It also starts embedded PostgreSQL unless a database URL is supplied. Development defaults to local polling. Standalone processes default to Vercel mode. Match the database, mode and region (default `iad1`). The unpinned client uses `deploymentId: null`, topic `resume-jobs` and group `resume-workers`.

### What verification covers

| Test family | Evidence and boundaries |
|---|---|
| [Node worker tests](tests/test_resume_worker.js) | Nine cases cover checkpoint reuse, lost acknowledgement, heartbeats, stale ownership, duplicate delivery, retries and publication recovery. |
| [Python integration tests](tests/test_resume_api.py) | Eleven cases with the optional broker enabled. They exercise actual file parsing, invalid input, scan handling, ownership, duplicates, API responses and simulated provider failures. |
| Verification for this edition | All 20 passed against isolated PostgreSQL and the official local Vercel broker for the broker case. Without that broker, one test skips. Automated tests use a mock model endpoint. |
| Earlier live evidence | The [benchmark directory](output/benchmarks/) holds the single run, nine comparison trials and local reader measurements. The [recovery directory](output/queue-recovery/) contains the event log and browser screenshots. Hosted deployment remains unverified. |

### First checks when a resume is stuck

**Queued.** Check the worker process, matching mode and region, publication timestamps, broker credentials, database connectivity and available slots. A green health endpoint only confirms Express is alive.

**Processing.** Check the owner and lease time, checkpoint presence and worker logs. Do not reset a live claim. **Retrying.** Check the next eligible time, provider limits and error category. **Ready but invisible.** Check the original tab's token, GET response, proxy path and expiry before submitting another paid job.

**Future review.** Update this guide when routes, schema, model, retention, retry policy or deployment change. Keep original evidence alongside new measurements so every comparison remains reproducible.
