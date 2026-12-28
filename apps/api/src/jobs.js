import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { ResumeError } from './errors.js';

const finishedRetention = "interval '24 hours'";
const pendingRetention = "interval '48 hours'";
const messageRetention = "interval '24 hours'";
export const maxAttempts = 3;
export const jobIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function createPool() {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to store resume jobs.');
  return new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
  });
}

export function createJobStore(pool = createPool()) {
  pool.on('error', error => console.error('Resume database connection failed:', error.name));

  // CREATE TABLE IF NOT EXISTS alone does not serialize concurrent first-time schema creation.
  const initialize = () => pool.query(`
    DO $schema$
    BEGIN
      PERFORM pg_advisory_xact_lock(774332619);
      CREATE TABLE IF NOT EXISTS resume_jobs (
        id uuid PRIMARY KEY,
        token_hash text NOT NULL UNIQUE,
        source_hash text NOT NULL,
        extension text NOT NULL,
        source bytea,
        extracted_text text,
        structured jsonb,
        resume jsonb,
        status text NOT NULL DEFAULT 'queued'
          CHECK (status IN ('queued', 'processing', 'retrying', 'ready', 'failed')),
        error text,
        error_status integer,
        attempt integer NOT NULL DEFAULT 0,
        available_at timestamptz NOT NULL DEFAULT now(),
        owner uuid,
        lease_until timestamptz,
        published_at timestamptz,
        publish_after timestamptz NOT NULL DEFAULT (now() + interval '30 seconds'),
        expires_at timestamptz NOT NULL DEFAULT (now() + ${pendingRetention})
      );
      ALTER TABLE resume_jobs ADD COLUMN IF NOT EXISTS assess boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS rating_marks jsonb,
        ADD COLUMN IF NOT EXISTS submitted_at timestamptz;
      CREATE INDEX IF NOT EXISTS resume_jobs_pending
        ON resume_jobs (available_at) WHERE status IN ('queued', 'retrying', 'processing');
      CREATE INDEX IF NOT EXISTS resume_jobs_publish_due
        ON resume_jobs (publish_after) WHERE status IN ('queued', 'retrying', 'processing');
      CREATE INDEX IF NOT EXISTS resume_jobs_expiry ON resume_jobs (expires_at);
    END
    $schema$;
  `);

  const updateOwned = async (jobId, owner, changes, values = []) => {
    // Check expiration after taking the row lock so a waiting writer cannot revive a lease.
    const { rowCount } = await pool.query(`
      WITH owned AS MATERIALIZED (
        SELECT id, lease_until, expires_at FROM resume_jobs
        WHERE id = $1 AND owner = $2 AND status = 'processing'
        FOR UPDATE
      )
      UPDATE resume_jobs SET ${changes}
      FROM owned WHERE resume_jobs.id = owned.id
        AND owned.lease_until > clock_timestamp() AND owned.expires_at > clock_timestamp()
    `, [jobId, owner, ...values]);
    return rowCount === 1;
  };

  const finish = (jobId, owner, status, resume, error, errorStatus) => updateOwned(jobId, owner, `
    status = $3, resume = $4, error = $5, error_status = $6,
    source = NULL, extracted_text = NULL, rating_marks = NULL, structured = NULL, owner = NULL, lease_until = NULL,
    expires_at = now() + ${finishedRetention}
  `, [status, resume, error, errorStatus]);

  return {
    pool,
    initialize,
    close: () => pool.end(),

    async submit({ token, file, extension, assess = false }) {
      const tokenHash = hash(token);
      const sourceHash = hash(file);
      await pool.query('DELETE FROM resume_jobs WHERE token_hash = $1 AND expires_at <= now()', [tokenHash]);
      const { rows: [job] } = await pool.query(`
        INSERT INTO resume_jobs (id, token_hash, source_hash, source, extension, assess, submitted_at)
        VALUES ($1, $2, $3, $4, $5, $6, now())
        ON CONFLICT (token_hash) DO UPDATE SET token_hash = EXCLUDED.token_hash
          WHERE resume_jobs.source_hash = EXCLUDED.source_hash
            AND resume_jobs.extension = EXCLUDED.extension AND resume_jobs.assess = EXCLUDED.assess
        RETURNING id AS "jobId", status, COALESCE(published_at + ${messageRetention} > now(), false) AS published
      `, [randomUUID(), tokenHash, sourceHash, file, extension, assess]);
      if (!job) throw new ResumeError(409, 'Use a new upload token for a different resume.');
      return job;
    },

    async get(jobId, token) {
      const { rows: [job] } = await pool.query(`
        SELECT id AS "jobId", status, resume, error, error_status AS "errorStatus"
        FROM resume_jobs
        WHERE id = $1 AND token_hash = $2 AND expires_at > now()
      `, [jobId, hash(token)]);
      return job;
    },

    async activity() {
      const { rows } = await pool.query(`
        SELECT left(id::text, 8) AS ref, status, attempt, assess, submitted_at AS "submittedAt",
          CASE WHEN status = 'processing' AND lease_until <= now() THEN 'Awaiting recovery'
               WHEN status = 'processing' AND structured IS NOT NULL THEN 'Finalizing'
               WHEN status = 'processing' AND extracted_text IS NOT NULL THEN 'Structuring'
               WHEN status = 'processing' THEN 'Reading file'
               ELSE initcap(status) END AS stage
        FROM resume_jobs WHERE expires_at > now()
        ORDER BY (status IN ('queued','processing','retrying')) DESC, submitted_at DESC NULLS LAST LIMIT 50
      `);
      return rows;
    },

    async nextJobId() {
      const { rows: [job] } = await pool.query(`
        SELECT id FROM resume_jobs WHERE expires_at > now() AND (
          (status IN ('queued', 'retrying') AND available_at <= now())
          OR (status = 'processing' AND lease_until <= now())
        ) ORDER BY available_at LIMIT 1
      `);
      return job?.id;
    },

    async claim(jobId, leaseMs) {
      const { rows: [job] } = await pool.query(`
        WITH pending AS (
          SELECT id, attempt FROM resume_jobs
          WHERE id = $1 AND expires_at > now() AND (
            (status IN ('queued', 'retrying') AND available_at <= now())
            OR (status = 'processing' AND lease_until <= now())
          )
          FOR UPDATE SKIP LOCKED
        )
        UPDATE resume_jobs AS job SET
          status = 'processing', owner = $2,
          lease_until = clock_timestamp() + $3 * interval '1 millisecond',
          attempt = LEAST(pending.attempt + 1, $4::integer)
        FROM pending WHERE job.id = pending.id
        RETURNING job.id, job.assess, job.extension, job.source, job.extracted_text, job.rating_marks, job.structured,
          job.attempt, job.owner, pending.attempt >= $4 AND job.structured IS NULL AS exhausted
      `, [jobId, randomUUID(), leaseMs, maxAttempts]);
      return job;
    },

    async nextAttemptDelay(jobId) {
      const { rows: [job] } = await pool.query(`
        SELECT GREATEST(1, ceil(extract(epoch FROM (
          CASE WHEN status = 'processing' THEN lease_until ELSE available_at END - now()
        ))))::integer AS delay
        FROM resume_jobs
        WHERE id = $1 AND expires_at > now() AND status IN ('queued', 'retrying', 'processing')
      `, [jobId]);
      return job?.delay;
    },

    renewLease: (jobId, owner, leaseMs) => updateOwned(jobId, owner, `
      lease_until = clock_timestamp() + $3 * interval '1 millisecond'
    `, [leaseMs]),
    saveText: (jobId, owner, value, marks = []) => updateOwned(jobId, owner,
      'extracted_text = $3, rating_marks = $4', [value, marks.length ? JSON.stringify(marks) : null]),
    saveStructured: (jobId, owner, value) => updateOwned(jobId, owner, 'structured = $3', [value]),
    ready: (jobId, owner, resume) => finish(jobId, owner, 'ready', resume, null, null),
    fail: (jobId, owner, error) => finish(jobId, owner, 'failed', null, error.message, error.status),
    retry: (jobId, owner, delay) => updateOwned(jobId, owner, `
      status = 'retrying', available_at = now() + $3 * interval '1 second',
      owner = NULL, lease_until = NULL
    `, [delay]),

    async claimPublish() {
      const { rows: [job] } = await pool.query(`
        UPDATE resume_jobs SET publish_after = now() + interval '30 seconds'
        WHERE id = (
          SELECT id FROM resume_jobs WHERE status IN ('queued', 'retrying', 'processing')
            AND publish_after <= now() AND expires_at > now()
          ORDER BY publish_after LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        RETURNING id
      `);
      return job?.id;
    },

    published: jobId => pool.query(
      `UPDATE resume_jobs SET published_at = now(), publish_after = now() + ${messageRetention}
        WHERE id = $1 AND (published_at IS NULL OR published_at + ${messageRetention} <= now())`,
      [jobId],
    ),
    expire: () => pool.query('DELETE FROM resume_jobs WHERE expires_at <= now()'),
  };
}
