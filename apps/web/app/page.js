'use client';

import { useEffect, useRef, useState } from 'react';

const pendingJobKey = 'resume-parser:pending-job';
const maxUploadMiB = Number(process.env.NEXT_PUBLIC_UPLOAD_MIB || 10);
const progressMessages = {
  uploading: 'Uploading your resume…',
  checking: 'Checking your resume status…',
  queued: 'Your resume is in the queue.',
  processing: 'Reading the resume and extracting its details…',
  retrying: 'The parser is retrying your resume…',
  reconnecting: 'Waiting to reconnect. We’ll keep checking your resume.',
};

function storePendingJob(job) {
  try {
    if (job) sessionStorage.setItem(pendingJobKey, JSON.stringify(job));
    else sessionStorage.removeItem(pendingJobKey);
  } catch {
    // Continue in this page if session storage is unavailable.
  }
}

function isTemporary(status) {
  return status === 408 || status === 429 || status >= 500;
}

function isActiveJob(status) {
  return status === 'queued' || status === 'processing' || status === 'retrying';
}

export default function Home() {
  const [view, setView] = useState({ status: 'idle' });
  const [job, setJob] = useState(null);
  const upload = useRef(null);
  const uploadToken = useRef(null);
  const pending = view.status === 'uploading' || Boolean(job);

  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(pendingJobKey));
      if (typeof saved?.jobId === 'string' && saved.jobId && typeof saved.token === 'string' && saved.token) {
        setView({ status: 'checking' });
        setJob(saved);
      }
    } catch {
      storePendingJob(null);
    }

    return () => upload.current?.abort();
  }, []);

  useEffect(() => {
    if (!job) return;

    const controller = new AbortController();
    let nextPoll;
    let delay = 750;

    function finish(result) {
      storePendingJob(null);
      setView(result);
      setJob(null);
    }

    async function poll() {
      try {
        const response = await fetch(`/api/resumes/${encodeURIComponent(job.jobId)}`, {
          headers: { 'X-Resume-Token': job.token },
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        const result = await response.json().catch(() => null);
        if (controller.signal.aborted) return;

        if (response.status === 404) {
          finish({ status: 'failed', message: 'This resume job is no longer available. Upload the resume again.' });
          return;
        }
        if (!response.ok && !isTemporary(response.status)) {
          finish({ status: 'failed', message: result?.error || 'Could not check this resume. Upload it again.' });
          return;
        }
        if (!response.ok || result?.jobId !== job.jobId) throw new Error('Missing job status');

        if (result.status === 'ready' && result.resume) {
          finish({ status: 'ready', resume: result.resume });
          return;
        }
        if (result.status === 'failed') {
          finish({ status: 'failed', message: result.error || 'The parser could not read this resume. Try again.' });
          return;
        }
        if (!isActiveJob(result.status)) throw new Error('Unexpected job status');

        setView({ status: result.status });
        delay = Math.min(delay * 1.5, 4_000);
      } catch {
        if (controller.signal.aborted) return;
        setView({ status: 'reconnecting' });
        delay = Math.min(delay * 2, 10_000);
      }
      nextPoll = setTimeout(poll, delay);
    }

    poll();
    return () => {
      clearTimeout(nextPoll);
      controller.abort();
    };
  }, [job]);

  async function parseResume(event) {
    event.preventDefault();
    if (pending || upload.current) return;

    const form = new FormData(event.currentTarget);
    const mode = form.get('mode');
    form.delete('mode');
    const file = form.get('file');
    if (!file?.size || file.size > maxUploadMiB * 1024 * 1024) {
      setView({ status: 'failed', message: `Choose a resume with content up to ${maxUploadMiB} MiB.` });
      return;
    }
    if (!/\.(pdf|docx)$/i.test(file.name)) {
      setView({ status: 'failed', message: 'Choose a PDF or DOCX resume.' });
      return;
    }

    const controller = new AbortController();
    upload.current = controller;
    setView({ status: 'uploading' });

    try {
      const token = uploadToken.current ?? crypto.randomUUID();
      uploadToken.current = token;
      const response = await fetch('/api/resumes', {
        method: 'POST',
        body: form,
        headers: { 'X-Resume-Token': token, 'X-Resume-Mode': mode },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]),
      });
      const result = await response.json().catch(() => null);
      if (controller.signal.aborted) return;

      if (response.status === 503 && result?.error) {
        setView({ status: 'upload-retry', message: result.error });
        return;
      }
      if (!response.ok && !isTemporary(response.status)) {
        uploadToken.current = null;
        setView({ status: 'failed', message: result?.error || 'The parser could not accept this resume. Try again.' });
        return;
      }
      if (response.status !== 202 || typeof result?.jobId !== 'string' || !result.jobId) {
        throw new Error('Missing upload confirmation');
      }

      const acceptedJob = { jobId: result.jobId, token };
      storePendingJob(acceptedJob);
      uploadToken.current = null;
      setView({ status: isActiveJob(result.status) ? result.status : 'checking' });
      setJob(acceptedJob);
    } catch {
      if (!controller.signal.aborted) {
        setView({ status: 'upload-retry', message: 'We couldn’t confirm the upload. Retry to check whether it was received.' });
      }
    } finally {
      upload.current = null;
    }
  }

  return (
    <>
      <header className="site-header">
        <div className="shell brand"><span className="brand-mark" aria-hidden="true">S</span> Skillscapital <a className="navlink" href="/queue">Queue activity →</a></div>
      </header>
      <main className="shell workspace">
        <h1>Resume parser</h1>
        <div className="workspace-grid">
          <form className="panel upload" onSubmit={parseResume}>
            <label htmlFor="resume">Upload a resume</label>
            <p id="file-help">PDF or DOCX · up to {maxUploadMiB} MiB. Extracted text is sent to OpenAI.</p>
            <input id="resume" name="file" type="file" accept=".pdf,.docx" aria-describedby="file-help" disabled={pending} required onChange={() => {
              uploadToken.current = null;
              setView({ status: 'idle' });
            }} />
            <fieldset className="modes" disabled={pending} onChange={() => { uploadToken.current = null; setView({ status: 'idle' }); }}>
              <legend>Output</legend>
              <label><input type="radio" name="mode" value="parse" defaultChecked /> Resume only</label>
              <label><input type="radio" name="mode" value="assess" /> Include skill assessment</label>
            </fieldset>
            <button type="submit" disabled={pending}>
              {view.status === 'uploading' ? 'Uploading…' : pending ? 'Parsing resume…' : view.status === 'upload-retry' ? 'Retry upload' : 'Parse resume'}
            </button>
          </form>

          <section className="panel result" aria-label="Parsed resume">
            {view.status === 'idle' && <p className="empty">Your parsed resume will appear here.</p>}
            {pending && <p role="status">{progressMessages[view.status]}</p>}
            {(view.status === 'failed' || view.status === 'upload-retry') && <p role="alert">{view.message}</p>}
            {view.status === 'ready' && <Resume resume={view.resume} />}
          </section>
        </div>
      </main>
    </>
  );
}

function Resume({ resume }) {
  const { fullName, email, phone, skills, experience, education, projects, certifications } = resume;

  return (
    <>
      <h2>{fullName || 'Parsed resume'}</h2>
      {(email || phone) && <p className="muted">{[email, phone].filter(Boolean).join(' · ')}</p>}

      {skills.length > 0 && (
        <section>
          <h3>Skills</h3>
          <ul className="skills">{skills.map((skill, index) => <li key={index}>{skill}</li>)}</ul>
        </section>
      )}
      {resume.selfRatings?.length > 0 && <section>
        <h3>Self-ratings from the resume</h3>
        <p className="muted">These graphics reflect the candidate’s own scale. They do not verify proficiency.</p>
        {resume.selfRatings.map(({ skill, value, scale, source }, index) => (
          <div key={index}>
            <strong>{skill}</strong>{' '}
            <meter aria-label={skill} min={0} max={scale} value={value} />{' '}
            {source === 'estimated bar' ? '≈ ' + value + '% filled' : value + ' / ' + scale}
          </div>
        ))}
      </section>}
      {resume.assessment && <section>
        <h3>Skill assessment</h3>
        <p className="muted">Based on statements in this resume. Context labels are model interpretations.</p>
        {!resume.assessment.length && <p>No skills found.</p>}
        {resume.assessment.map(({ skill, evidence }) => <article className="evidence" key={skill}>
          <h4>{skill}</h4>
          {!evidence.length && <p>No matching source quote</p>}
          {evidence.map(({ context, quote }, i) => <p key={i}><strong>{context}</strong> · “{quote}”</p>)}
        </article>)}
      </section>}
      {experience.length > 0 && (
        <section>
          <h3>Work experience</h3>
          {experience.map((job, index) => (
            <article key={index}>
              <h4>{[job.title, job.employer].filter(Boolean).join(' · ') || 'Role'}</h4>
              {job.dates && <p className="muted">{job.dates}</p>}
              {job.highlights.length > 0 && <ul>{job.highlights.map((highlight, i) => <li key={i}>{highlight}</li>)}</ul>}
            </article>
          ))}
        </section>
      )}
      {education.length > 0 && (
        <section>
          <h3>Education</h3>
          <ul>{education.map((entry, index) => <li key={index}>{[entry.qualification, entry.institution].filter(Boolean).join(' · ') || 'Education entry'}</li>)}</ul>
        </section>
      )}
      {projects.length > 0 && (
        <section>
          <h3>Projects</h3>
          {projects.map((project, index) => (
            <article key={index}>
              <h4>{project.name || 'Project'}</h4>
              {project.dates && <p className="muted">{project.dates}</p>}
              {project.highlights.length > 0 && <ul>{project.highlights.map((highlight, i) => <li key={i}>{highlight}</li>)}</ul>}
            </article>
          ))}
        </section>
      )}
      {certifications.length > 0 && (
        <section>
          <h3>Certifications</h3>
          <ul>{certifications.map((entry, index) => <li key={index}>{[entry.name, entry.date].filter(Boolean).join(' · ')}</li>)}</ul>
        </section>
      )}
      <details>
        <summary>View JSON</summary>
        <pre>{JSON.stringify(resume, null, 2)}</pre>
      </details>
    </>
  );
}
