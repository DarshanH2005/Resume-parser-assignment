'use client';

import { useEffect, useState } from 'react';

// One worker with two slots. The third upload retries after five seconds.
const plan = [
  [0, 0.4, 1, 7],
  [0.2, 0.7, 1.4, 3],
  [0.3, 3, 3.6, 5, 10, 13],
  [0.8, 5, 5.6, 9],
  [1.1, 7, 7.6, 11],
];

function simulate(time) {
  return plan.map(([arrival, start, read, end, retry, finish], i) => {
    const stage = time < arrival ? 'Incoming' : time < start ? 'Queued' : time < read ? 'Reading file'
      : time < end ? 'Structuring' : time < retry ? 'Retrying' : time < finish ? 'Structuring' : 'Ready';
    return {
      ref: 'PDF 0' + (i + 1), stage, assess: i % 2 === 0, arrival,
      attempt: time < start ? 0 : time >= retry ? 2 : 1,
      status: ['Reading file', 'Structuring'].includes(stage) ? 'processing' : stage.toLowerCase(),
    };
  });
}

export default function Queue() {
  const [demo, setDemo] = useState(false);
  const [jobs, setJobs] = useState([]);
  const [sync, setSync] = useState('Connecting…');
  const [tick, setTick] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (demo) return;
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        const response = await fetch('/api/activity', { cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
        if (!response.ok) throw Error();
        const data = await response.json();
        if (!controller.signal.aborted) {
          setJobs(data);
          setSync('Updated ' + new Date().toLocaleTimeString());
        }
      } catch {
        if (!controller.signal.aborted) setSync('Disconnected · showing last snapshot');
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 2500);
    }
    poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [demo]);

  useEffect(() => {
    if (!demo || !playing || tick >= 130) return;
    const timer = setTimeout(() => setTick(tick + 1), 100);
    return () => clearTimeout(timer);
  }, [demo, playing, tick]);

  const rows = demo ? simulate(tick / 10) : jobs;
  const count = status => rows.filter(row => row.status === status).length;
  function replay() { setDemo(true); setTick(0); setPlaying(true); }

  return <>
    <header className="site-header"><div className="shell brand"><span className="brand-mark">S</span> Skillscapital <a className="navlink" href="/">← Resume parser</a></div></header>
    <main className="shell workspace board">
      <h1>Queue activity</h1>
      <div className="switches">
        <button aria-pressed={!demo} onClick={() => setDemo(false)}>Live jobs</button>
        <button aria-pressed={demo} onClick={replay}>Simulate 5 resumes</button>
      </div>
      {demo ? <div className="panel replay">
        <b>Simulation · 2 processing slots · no API calls</b>
        <p>{tick < 50 ? 'Five files arrive within 1.1 seconds. Each free slot takes the next waiting file.' : tick < 100 ? 'PDF 03 hit a temporary model error. It waits five seconds while other files move ahead.' : tick < 130 ? 'PDF 03 is trying again using its saved text. It skips file reading.' : 'All five completed. PDF 03 finished last after one retry.'}</p>
        <div className="switches">
          <button onClick={() => tick === 130 ? replay() : setPlaying(!playing)}>{tick === 130 ? 'Replay' : playing ? 'Pause' : 'Play'}</button>
          <input type="range" aria-label="Simulation time" min="0" max="130" value={tick} onChange={e => { setPlaying(false); setTick(+e.target.value); }} />
          <span>{(tick / 10).toFixed(1)} / 13 s</span>
        </div>
      </div> : <p className="muted">{sync} · Up to 50 unexpired jobs, active first. Counts reflect the rows shown. Short stages may pass between updates.</p>}
      <div className="totals">{['queued','processing','retrying','ready','failed'].map(status => <div key={status}>{status}<b>{count(status)}</b></div>)}</div>
      <div className="panel ledger">
        <table><thead><tr><th>Job</th><th>Arrival</th><th>Pipeline</th><th>Stage</th><th>Attempt</th></tr></thead>
          <tbody>{rows.map(row => <tr key={row.ref}>
            <td>{row.ref}</td><td>{demo ? '+' + row.arrival + 's' : row.submittedAt ? new Date(row.submittedAt).toLocaleString() : '—'}</td>
            <td>{row.assess ? 'Parse + assess' : 'Parse'}</td>
            <td><span className={'phase ' + row.status}>{row.stage}</span></td><td>{row.attempt || '—'}</td>
          </tr>)}</tbody>
        </table>
        {!rows.length && <p>No jobs to display yet. Upload a resume or try the simulation.</p>}
      </div>
    </main>
  </>;
}
