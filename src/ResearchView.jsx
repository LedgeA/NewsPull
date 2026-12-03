import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, BookOpen, CalendarDays, ChevronRight, Code2, FileText, Link2, Search } from 'lucide-react';
import { currentWeek } from './reader.js';

const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

function PaperLabels({ paper }) {
  return (
    <div className="story-labels">
      <span className={'topic paper-status status-' + paper.status.toLowerCase()}>{paper.status}</span>
      {paper.topics.map((topic) => <span className="paper-topic" key={topic}>{topic}</span>)}
    </div>
  );
}

function PaperCard({ paper, active, onSelect, linked }) {
  const moreAuthors = paper.authors.length - 2;
  return (
    <article className={'story-card paper-card' + (active ? ' paper-active' : '')}>
      <div className="story-content">
        <PaperLabels paper={paper} />
        <h2><button id={'paper-' + paper.id} type="button" onClick={onSelect} aria-current={active || undefined}>{paper.title}</button></h2>
        <p className="paper-byline">{paper.authors.slice(0, 2).join(', ')}{moreAuthors > 0 ? ' +' + moreAuthors + ' more' : ''}</p>
        <p>{paper.summary ?? paper.abstract.slice(0, 240) + (paper.abstract.length > 240 ? '…' : '')}</p>
        <div className="story-footer paper-footer">
          <span className="story-meta"><BookOpen size={14} aria-hidden="true" />{paper.venue ?? paper.sourceName}</span>
          {linked && <span className="story-meta paper-related"><Link2 size={15} aria-hidden="true" />Related news</span>}
          <button className="open-brief" type="button" aria-label={'View paper: ' + paper.title} onClick={onSelect}>View paper <ChevronRight size={15} aria-hidden="true" /></button>
        </div>
      </div>
    </article>
  );
}

function PaperDetail({ paper, story, onOpenStory, onBack, backRef }) {
  return (
    <aside className="detail research-detail" aria-labelledby="paper-detail-heading" key={paper.id}>
      <button className="back-button" type="button" onClick={onBack} ref={backRef}><ArrowLeft size={18} aria-hidden="true" />Back to papers</button>
      <div className="detail-card">
        <div className="detail-header">
          <span className="detail-header-icon"><BookOpen size={17} aria-hidden="true" /></span>
          <h2 id="paper-detail-heading">Paper details</h2>
        </div>
        <div className="detail-body">
          <div className="detail-intro paper-intro">
            <PaperLabels paper={paper} />
            <h3>{paper.title}</h3>
            <p className="paper-byline">{paper.authors.join(', ')}</p>
            <div className="paper-links">
              <a className="primary-button" href={paper.readUrl ?? 'https://arxiv.org/abs/' + paper.arxiv} target="_blank" rel="noreferrer">Read paper <ArrowUpRight size={15} aria-hidden="true" /></a>
              {paper.codeUrl && <a className="outline-button" href={paper.codeUrl} target="_blank" rel="noreferrer"><Code2 size={16} aria-hidden="true" />View code</a>}
            </div>
          </div>
          <section className="detail-section paper-abstract" aria-label="Abstract">
            <h4>{paper.abstract ? 'Abstract' : 'Abstract preview'}</h4>
            <p>{paper.abstract ?? paper.abstractPreview}</p>
          </section>
          <section className="detail-section" aria-label="Publication details">
            <h4>Publication details</h4>
            <dl className="paper-metadata">
              <dt>{paper.eventKind === 'accepted' ? 'Acceptance announced' : paper.status === 'Published' ? 'Published' : 'First posted'}</dt>
              <dd><time dateTime={paper.date}>{dateFormat.format(new Date(paper.date))}</time></dd>
              {paper.venue && <><dt>Venue</dt><dd>{paper.venue}</dd></>}
              {paper.arxiv && <><dt>arXiv ID</dt><dd>{paper.arxiv}</dd></>}
              {paper.doi && <><dt>DOI</dt><dd>{paper.doi}</dd></>}
              <dt>Source</dt><dd><a href={paper.sourceUrl} target="_blank" rel="noreferrer">{paper.sourceName} <ArrowUpRight size={13} aria-hidden="true" /></a></dd>
            </dl>
          </section>
          {story && (
            <section className="detail-section">
              <h4>Related news</h4>
              <button className="related-entry" type="button" onClick={() => onOpenStory(story.id)}><FileText size={16} aria-hidden="true" />{story.title}<ChevronRight size={16} aria-hidden="true" /></button>
            </section>
          )}
        </div>
      </div>
    </aside>
  );
}

export default function ResearchView({ query, clearSearch, initialPaperId, stories, onOpenStory, live, notice }) {
  const [topic, setTopic] = useState('');
  const [selectedId, setSelectedId] = useState(initialPaperId);
  const [openQuery, setOpenQuery] = useState(
    initialPaperId && window.matchMedia('(max-width: 900px)').matches ? query : null,
  );
  const backRef = useRef(null);
  const results = (live.papers ?? []).filter((paper) => !topic || paper.topics.includes(topic));
  const topics = [...new Set((live.papers ?? []).flatMap((paper) => paper.topics))].sort();
  const selected = results.find((paper) => paper.id === selectedId) ?? results[0];
  const storyFor = (paper) => stories.find((story) => story.id === paper.storyId) ??
    (paper.storyId ? { id: paper.storyId, title: 'Open related story' } : undefined);
  const showDetail = openQuery === query && selected?.id === selectedId;

  useEffect(() => {
    if (showDetail) backRef.current?.focus({ preventScroll: true });
  }, [showDetail, selectedId]);

  function selectPaper(id) {
    setSelectedId(id);
    if (window.matchMedia('(max-width: 900px)').matches) {
      setOpenQuery(query);
      window.scrollTo(0, 0);
    }
  }

  function backToPapers() {
    setOpenQuery(null);
    window.requestAnimationFrame(() => document.getElementById('paper-' + selectedId)?.focus());
  }

  return (
    <main className={'page research-page' + (showDetail ? ' showing-detail' : '')} id="main-content">
      <div className="page-heading feed-heading">
        <div>
          <h1>Research</h1>
          <p className="subheading"><CalendarDays size={17} aria-hidden="true" />{currentWeek()} <span className="heading-separator" /> Weekly selection</p>
        </div>
      </div>
      <div className="feed-layout">
        <section className="feed" aria-label="Research papers">
          <div className="feed-toolbar">
            <div className="filters" aria-label="Filter papers by topic">
              {['', ...topics].map((name) => (
                <button className={name === topic ? 'filter active' : 'filter'} type="button" key={name} aria-pressed={topic === name} onClick={() => { setTopic(name); setOpenQuery(null); }}>{name || 'All papers'}</button>
              ))}
            </div>
            <span className="feed-count">{results.length} {results.length === 1 ? 'paper' : 'papers'}</span>
          </div>
          <div className="story-list">
            {results.map((paper) => <PaperCard key={paper.id} paper={paper} active={selected?.id === paper.id} linked={Boolean(storyFor(paper))} onSelect={() => selectPaper(paper.id)} />)}
            {results.length === 0 && <div className="empty-state"><Search size={24} aria-hidden="true" /><h2>{notice || (live?.loading ? 'Loading papers…' : 'No papers found')}</h2><p>Search by title, author, topic, or arXiv ID.</p>{(query || topic) && <button className="outline-button" type="button" onClick={() => { setTopic(''); clearSearch(); }}>Clear filters</button>}</div>}
          </div>
          {Boolean(live?.sources?.some((source) => source.state !== 'ok')) && <details className="source-availability">
            <summary>Some Research sources have limited coverage</summary>
            <ul>{live.sources.filter(({ state }) => state !== 'ok').map((source) => <li key={source.id}>{({
              'arxiv-ai': 'arXiv AI', 'arxiv-ml': 'arXiv Machine Learning', 'arxiv-cv': 'arXiv Computer Vision', 'openreview-iclr': 'OpenReview ICLR',
            })[source.id]}: {source.detail ?? 'Unavailable during the most recent check.'}</li>)}</ul>
          </details>}
        </section>
        {selected && <PaperDetail paper={selected} story={storyFor(selected)} onOpenStory={onOpenStory} onBack={backToPapers} backRef={backRef} />}
      </div>
    </main>
  );
}
