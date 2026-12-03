import React, { useEffect, useRef, useState } from 'react';
import { Archive, ArrowDownToLine, CalendarDays, Circle, LibraryBig, Menu, Moon, Newspaper, RefreshCw, Rss, Search, Sun } from 'lucide-react';
import { Brand, StoryCard, StoryDetail } from './Story.jsx';
import Sources from './Sources.jsx';
import ResearchView from './ResearchView.jsx';
import { currentWeek } from './reader.js';

const navigation = [
  ['week', 'This week', Newspaper], ['unread', 'Unread', Circle], ['archive', 'Archive', Archive],
  ['research', 'Research', LibraryBig], ['sources', 'Sources', Rss],
];
const manila = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' });
const researchDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', calendar: 'iso8601',
  year: 'numeric', month: '2-digit', day: '2-digit' });

async function request(path, options) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...options });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
    if (response.status === 401) {
      window.location.replace('/sign-in');
      throw new Error('Sign-in expired.');
    }
    if (response.status >= 400 && response.status < 500 && response.headers.get('content-type')?.startsWith('application/json')) {
      const result = await response.json();
      if (typeof result.error === 'string') throw new Error(result.error);
    }
    throw new Error('NewsPull is temporarily unavailable.');
  }
  return response.json();
}

function toCard(story) { return { ...story, detail: story.summary, time: manila.format(story.publishedMs) }; }

function toPaper(paper) {
  const date = Object.fromEntries(researchDate.formatToParts(paper.publishedMs).map(({ type, value }) => [type, value]));
  return { ...paper, date: paper.eventDate ?? [date.year, date.month, date.day].join('-'),
    status: paper.status.charAt(0).toUpperCase() + paper.status.slice(1) };
}

function getTheme() {
  try { if (localStorage.getItem('newspull:theme') === 'light') return 'light'; }
  catch {}
  return 'dark';
}

export default function App() {
  const [view, setView] = useState('week');
  const [query, setQuery] = useState('');
  const [genre, setGenre] = useState('');
  const [genres, setGenres] = useState([]);
  const [offset, setOffset] = useState(0);
  const [feed, setFeed] = useState(null);
  const [papers, setPapers] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [detachedStory, setDetachedStory] = useState(null);
  const [status, setStatus] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [phoneDetail, setPhoneDetail] = useState(false);
  const [menu, setMenu] = useState(false);
  const [theme, setTheme] = useState(getTheme);
  const [installPrompt, setInstallPrompt] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [readingBusy, setReadingBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [notice, setNotice] = useState('');
  const backRef = useRef(null);
  const refreshKey = useRef(null);
  const statusKey = useRef(null);
  const reload = () => setGeneration((current) => current + 1);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('newspull:theme', theme); } catch {}
  }, [theme]);

  useEffect(() => {
    const onInstall = (event) => { event.preventDefault(); setInstallPrompt(event); };
    const onPageShow = (event) => { if (event.persisted) window.location.reload(); };
    const onStorage = (event) => { if (event.key === 'newspull:logout') window.location.replace('/sign-in'); };
    window.addEventListener('beforeinstallprompt', onInstall);
    window.addEventListener('focus', reload);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('beforeinstallprompt', onInstall);
      window.removeEventListener('focus', reload);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    let timer;
    let delay = 25_000;
    let checking = false;
    async function check() {
      if (checking) return;
      checking = true;
      if (document.visibilityState === 'visible') {
        try {
          const nextStatus = await request('/api/status', { signal: abort.signal });
          if (abort.signal.aborted) return;
          const nextKey = JSON.stringify([nextStatus.currentEdition, nextStatus.latest?.id, nextStatus.latest?.completedMs,
            nextStatus.processing?.publicationMs]);
          if (statusKey.current && statusKey.current !== nextKey) { delay = 25_000; reload(); }
          else if (statusKey.current) delay = Math.min(120_000, delay + 15_000);
          statusKey.current = nextKey;
          setStatus(nextStatus);
        } catch (error) {
          if (!abort.signal.aborted) { setNotice(error.message); delay = Math.min(120_000, delay + 15_000); }
        }
      }
      checking = false;
      if (!abort.signal.aborted) timer = setTimeout(check, delay);
    }
    check();
    window.addEventListener('focus', checkOnFocus);
    function checkOnFocus() { clearTimeout(timer); if (!abort.signal.aborted) void check(); }
    return () => { clearTimeout(timer); abort.abort(); window.removeEventListener('focus', checkOnFocus); };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const parameters = new URLSearchParams({ view, q: query, offset: String(offset), genre });
        const location = view === 'research' ? '/api/research?' + new URLSearchParams({ q: query }) :
          view === 'sources' ? '/api/sources' : '/api/feed?' + parameters;
        const nextData = await request(location, { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (view === 'research') setPapers({ ...nextData, papers: nextData.papers.map(toPaper) });
        else if (view === 'sources') setCatalog(nextData);
        else {
          setFeed(nextData);
          if (!offset && nextData.genres) setGenres(nextData.genres);
        }
        setNotice('');
      } catch (error) {
        if (!abort.signal.aborted) setNotice(error.message);
      }
    }, query ? 250 : 0);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [view, query, genre, offset, generation]);

  useEffect(() => { if (phoneDetail) backRef.current?.focus(); }, [phoneDetail, selectedId]);

  const stories = feed?.stories.map(toCard) ?? [];
  const story = (detachedStory?.id === selectedId ? toCard(detachedStory) : null) ??
    stories.find((item) => item.id === selectedId) ?? stories[0];
  const openView = (nextView) => {
    setMenu(false); setQuery(''); setGenre(''); setOffset(0); setView(nextView); setPhoneDetail(false);
    setSelectedId(null); setDetachedStory(null); setNotice('');
    if (nextView !== view && !['research', 'sources'].includes(nextView)) setFeed(null);
  };

  async function writeReading(id, action) {
    try {
      const result = await request(`/api/stories/${id}/reading`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action),
      });
      setFeed((current) => current && ({ ...current, stories: current.stories.map((item) => item.id === id ? {
        ...item, read: Boolean(result.is_read), newSource: item.sourceRevision > result.seen_revision,
      } : item) }));
      setDetachedStory((item) => item?.id === id ? { ...item, read: Boolean(result.is_read),
        newSource: item.sourceRevision > result.seen_revision } : item);
    } catch (error) { setNotice(error.message); }
  }

  async function openStory(id) {
    const inFeed = !['research', 'sources'].includes(view) && stories.find((item) => item.id === id);
    try {
      const selected = inFeed || await request('/api/stories/' + id);
      if (!inFeed) setDetachedStory(selected);
      if (view === 'research') { setView('week'); setQuery(''); setGenre(''); setOffset(0); setFeed(null); }
      setSelectedId(id);
      if (window.matchMedia('(max-width: 900px)').matches) { setPhoneDetail(true); window.scrollTo(0, 0); }
      if (selected.newSource) void writeReading(id, { seenRevision: selected.sourceRevision });
    } catch (error) { setNotice(error.message); }
  }

  async function refresh() {
    refreshKey.current ??= crypto.randomUUID();
    setRefreshing(true);
    try {
      const { id } = await request('/api/refresh', { method: 'POST', headers: { 'idempotency-key': refreshKey.current } });
      refreshKey.current = null;
      setStatus((current) => current?.latest?.id === id ? current :
        { ...current, latest: { id, completedMs: null }, sourceIssues: [] });
      reload();
    } catch (error) { setNotice(error.message); }
    finally { setRefreshing(false); }
  }

  const heading = query.trim() ? 'Search results' : navigation.find(([id]) => id === view)[1];
  const statusText = status?.latest?.error ? 'Refresh failed' :
    status?.latest?.completedMs != null ? `Last refresh finished ${manila.format(status.latest.completedMs)}` :
    status?.latest ? 'Refresh in progress' : 'Awaiting first refresh';
  const processingNote = status?.pausedModels?.length ? `${status.pausedModels[0].model} resumes after ${manila.format(status.pausedModels[0].resumeMs)}` :
    status?.latest?.error ?? status?.processing?.error;
  const sourceIssues = status?.sourceIssues ?? [];
  const coverageLabels = { retrying: 'Retry scheduled', held: 'On hold', partial: 'Partial coverage' };
  return <>
    <a className="skip-link" href="#main-content">Skip to content</a>
    <header className="topbar">
      <div className="topbar-brand">
        <button className="icon-button menu-toggle" type="button" aria-label="Reader navigation" aria-expanded={menu} onClick={() => setMenu(!menu)}><Menu size={20} /></button>
        <Brand onClick={() => openView('week')} />
      </div>
      <div className="topbar-content">
        {view !== 'sources' && <label className="search-box"><Search size={19} aria-hidden="true" />
          <input type="search" aria-label={view === 'research' ? 'Search papers' : 'Search stories'}
            placeholder={view === 'research' ? 'Search papers…' : 'Search stories or sources…'} maxLength={160} value={query}
            onChange={(event) => { setQuery(event.target.value); setOffset(0); setPhoneDetail(false); }} />
        </label>}
        <div className="refresh-group">
          <button className="outline-button refresh-button" type="button" aria-label="Refresh stories" disabled={refreshing} onClick={refresh}><RefreshCw size={16} /><span>Refresh</span></button>
          <button className="outline-button theme-button" type="button" aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}</button>
        </div>
      </div>
    </header>
    <div className="app-layout">
      <aside className={'sidebar' + (menu ? ' sidebar-open' : '')}>
        <nav aria-label="Reader navigation">
          {navigation.map(([id, label, Icon]) => <button className={'nav-item' + (id === view ? ' active' : '')}
            type="button" key={id} aria-current={id === view ? 'page' : undefined} onClick={() => openView(id)}><Icon size={18} />{label}</button>)}
        </nav>
        <div className="sidebar-footer">
          {installPrompt && <button className="nav-item" type="button" onClick={() => { void installPrompt.prompt(); setInstallPrompt(null); }}><ArrowDownToLine size={17} />Install NewsPull</button>}
          <form method="post" action="/sign-out" onSubmit={() => {
            try { localStorage.setItem('newspull:logout', String(Date.now())); } catch {}
          }}><button className="nav-item" type="submit">Sign out</button></form>
        </div>
      </aside>
      {menu && <button type="button" className="menu-scrim" aria-label="Close navigation" onClick={() => setMenu(false)} />}
      {view === 'sources' ? <Sources data={catalog} request={request} onChange={reload} /> :
        view === 'research' ? <ResearchView live={papers ?? { loading: true }} notice={notice} query={query}
          clearSearch={() => setQuery('')} stories={stories} onOpenStory={openStory} /> :
      <main id="main-content" className={'page' + (phoneDetail ? ' showing-detail' : '')}>
        <div className="page-heading feed-heading"><div>
          <h1>{heading}</h1>
          <p className="subheading"><CalendarDays size={17} />{view === 'week' && !query.trim() && `${currentWeek()} · `}{statusText}</p>
          {processingNote && <p className="subheading">{processingNote}</p>}
          {sourceIssues.length > 0 && <details className="source-availability">
            <summary>{sourceIssues[0].name}{sourceIssues.length > 1 ? ` and ${sourceIssues.length - 1} more` : ''} · Limited coverage</summary>
            <ul>{sourceIssues.map(({ id, name, state, detail }) =>
              <li key={id}><strong>{name}</strong> · {coverageLabels[state]}{detail ? ` · ${detail}` : ''}</li>)}</ul>
          </details>}
        </div></div>
        <div className="feed-layout">
          <section className="feed" aria-label="Stories">
            {genres.length > 0 && <div className="feed-toolbar"><label className="genre-filter">Genre
              <select value={genre} onChange={(event) => { setGenre(event.target.value); setOffset(0); setSelectedId(null); setDetachedStory(null); }}>
                <option value="">All genres</option>{genres.map((name) => <option key={name} value={name}>{name}</option>)}
              </select></label></div>}
            <div className="story-list">
              {stories.map((item) => <StoryCard key={item.id} story={item} selected={story?.id === item.id} onOpen={openStory} />)}
              {!stories.length && <div className="empty-state"><h2>{notice || (feed ? 'No matching stories' : 'Loading stories…')}</h2></div>}
              {(offset > 0 || feed?.nextOffset != null) && <nav aria-label="Feed pages" className="detail-actions">
                {offset > 0 && <button className="outline-button" type="button" onClick={() => setOffset(Math.max(0, offset - 30))}>Previous stories</button>}
                {feed?.nextOffset != null && <button className="outline-button" type="button" onClick={() => setOffset(feed.nextOffset)}>More stories</button>}
              </nav>}
            </div>
          </section>
          {story && <StoryDetail story={story} onOpenRelated={openStory} backRef={backRef} onBack={() => {
            setPhoneDetail(false);
            requestAnimationFrame(() => document.getElementById(`story-${story.id}`)?.focus());
          }} readingBusy={readingBusy} onToggleRead={async () => {
            setReadingBusy(true);
            await writeReading(story.id, { read: !story.read });
            setReadingBusy(false);
          }} />}
        </div>
      </main>}
    </div>
    <div className="status-region" role="status">{notice && <span className="toast">{notice}</span>}</div>
  </>;
}
