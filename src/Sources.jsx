import React, { useState } from 'react';
import { ArrowUpRight, Rss } from 'lucide-react';

const kinds = [
  ['rss', 'Approved RSS feed'], ['atom', 'Approved Atom feed'], ['index', 'Approved website index'],
  ['github', 'Public GitHub repository'], ['bluesky', 'Public Bluesky account'], ['transcript', 'Approved transcript source'],
];
const states = { ok: 'Checked', partial: 'Partial coverage', held: 'On hold' };
const manila = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' });

export default function Sources({ data, request, onChange }) {
  const [kind, setKind] = useState('rss');
  const [value, setValue] = useState('');
  const [individual, setIndividual] = useState(false);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState('');
  async function submit(event) {
    event.preventDefault();
    if (busy || !value.trim()) return;
    setBusy('add');
    setFeedback('');
    try {
      await request('/api/sources', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, url: value.trim(), ...(kind === 'bluesky' ? { individual } : {}) }) });
      setValue('');
      setIndividual(false);
      setFeedback('Source enabled. It will be checked on the next refresh.');
      onChange();
    } catch (error) { setFeedback(error.message); }
    finally { setBusy(''); }
  }

  async function toggle(source) {
    setBusy(source.id);
    setFeedback('');
    try {
      await request('/api/sources/' + encodeURIComponent(source.id), { method: 'PUT',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: !source.enabled }) });
      setFeedback(source.enabled ? 'Source paused.' : 'Source enabled.');
      onChange();
    } catch (error) { setFeedback(error.message); }
    finally { setBusy(''); }
  }

  return <main id="main-content" className="page sources-page">
    <div className="page-heading feed-heading"><div><h1>Sources</h1><p className="subheading">
      <Rss size={16} aria-hidden="true" />Manage tracked sources and see what the last refresh could verify.
    </p></div></div>
    <form className="live-source-form detail-card" onSubmit={submit}>
      <label>Source type<select value={kind} onChange={(event) => setKind(event.target.value)}>
        {kinds.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>URL or account<input required value={value} maxLength={1000} onChange={(event) => setValue(event.target.value)}
        placeholder={kind === 'github' ? 'owner/repository' : kind === 'bluesky' ? 'example.bsky.social' : 'https://…'} /></label>
      <button className="outline-button" type="submit" disabled={Boolean(busy)}>Add source</button>
      {kind === 'bluesky' && <label className="individual-source">
        <input type="checkbox" checked={individual} onChange={(event) => setIndividual(event.target.checked)} />
        This is an individual author. Include their relevant opinions.
      </label>}
      {feedback && <p role="status">{feedback}</p>}
    </form>
    <ul className="live-source-list" aria-label="Tracked sources">
      {data?.sources?.map((source) => <li className="detail-card" key={source.id}>
        <div>
          <a href={source.url} target="_blank" rel="noreferrer">{source.name} <ArrowUpRight size={13} aria-hidden="true" /></a>
          <p>{source.enabled ? states[source.report?.state] ?? 'Awaiting first check' : 'Paused'}
            {source.enabled && source.report?.detail ? ' · ' + source.report.detail : ''}</p>
          {source.enabled && source.report?.lastCheckedMs && <p>Last check: {manila.format(source.report.lastCheckedMs)}
            {source.report.lastOkMs ? ` · Last complete check: ${manila.format(source.report.lastOkMs)}` : ''}</p>}
        </div>
        <button className="outline-button" type="button" disabled={Boolean(busy)} onClick={() => toggle(source)}
          aria-label={(source.enabled ? 'Pause ' : 'Enable ') + source.name}>{source.enabled ? 'Pause' : 'Enable'}</button>
      </li>)}
    </ul>
    {!data && <p>Loading sources…</p>}
  </main>;
}
