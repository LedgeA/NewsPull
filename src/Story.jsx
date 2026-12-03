import React from 'react';
import { ArrowLeft, Check, ChevronRight, Circle, Clock3, ExternalLink, FileText, Layers2, Newspaper } from 'lucide-react';

export function Brand({ onClick }) {
  return (
    <button className="brand" type="button" onClick={onClick} aria-label="NewsPull home">
      <span className="brand-mark"><Layers2 size={21} strokeWidth={2.4} aria-hidden="true" /></span>
      <span>News<span className="brand-emphasis">Pull</span></span>
    </button>
  );
}

function StoryLabels({ story, showAllGenres = false }) {
  const labels = showAllGenres ? story.genres : story.genres.slice(0, 1);
  return (
    <div className="story-labels">
      {labels.map((genre) => <span className={'topic topic-' + genre.toLowerCase()} key={genre}>{genre}</span>)}
      {story.newSource && <span className="new-source"><i />New source</span>}
      {(story.newsSourceCount ?? story.sources.length) === 1 && <span className="single-source">Single source</span>}
    </div>
  );
}

export function StoryCard({ story, selected, onOpen }) {
  return (
    <article className={story.image ? 'story-card lead-story' : 'story-card compact-story'}>
      {story.image && (
        <div className="story-cover">
          <img src={story.image} alt={story.imageAlt} />
        </div>
      )}
      <div className="story-content">
        <StoryLabels story={story} />
        <h2><button id={'story-' + story.id} type="button" onClick={() => onOpen(story.id)} aria-current={selected || undefined}>{story.title}</button></h2>
        <p>{story.summary}</p>
        <div className="story-footer">
          <span className="story-meta"><Layers2 size={15} aria-hidden="true" />{story.sources.length} {story.sources.length === 1 ? 'source' : 'sources'}</span>
          <span className="story-meta story-time"><Clock3 size={15} aria-hidden="true" />{story.time}</span>
          {story.read && <span className="story-meta read-indicator"><Check size={15} aria-hidden="true" />Read</span>}
          <button className="open-brief" aria-label={'Open brief: ' + story.title} type="button" onClick={() => onOpen(story.id)}>Open brief <ChevronRight size={15} aria-hidden="true" /></button>
        </div>
      </div>
    </article>
  );
}

export function StoryDetail({ story, onToggleRead, onBack, backRef, onOpenRelated, readingBusy = false }) {
  return (
    <aside className="detail" aria-labelledby="detail-heading">
      <button className="back-button" type="button" ref={backRef} onClick={onBack}><ArrowLeft size={18} aria-hidden="true" />Back to stories</button>
      <div className="detail-card">
        <div className="detail-header">
          <span className="detail-header-icon"><FileText size={18} aria-hidden="true" /></span>
          <h2 id="detail-heading">Story brief</h2>
        </div>
        <div className="detail-body">
          <div className="detail-intro">
            <StoryLabels story={story} showAllGenres />
            <h3>{story.title}</h3>
            <p>{story.detail}</p>
            <div className="detail-actions">
              <button className="outline-button" type="button" disabled={readingBusy} onClick={() => onToggleRead(story.id)}>
                {story.read ? <Circle size={15} aria-hidden="true" /> : <Check size={17} aria-hidden="true" />}
                {story.read ? 'Mark unread' : 'Mark as read'}
              </button>
            </div>
          </div>
          {story.uncertainty?.length > 0 && <section className="detail-section">
            <h4>What remains uncertain</h4>
            <ul className="uncertainty-list">{story.uncertainty.map((item, index) => <li key={index}>{item}</li>)}</ul>
          </section>}
          {story.historicalBrief && story.historicalBrief !== story.detail && <details className="detail-section">
            <summary>Earlier coverage</summary><p>{story.historicalBrief}</p>
          </details>}
          {story.relatedStoryId && onOpenRelated && <section className="detail-section">
            <h4>Related coverage</h4>
            <button className="related-entry" type="button" onClick={() => onOpenRelated(story.relatedStoryId)}>
              <FileText size={16} aria-hidden="true" />Open original story<ChevronRight size={16} aria-hidden="true" />
            </button>
          </section>}
          <section className="detail-section" aria-label="Source coverage">
            <h4>Sources <span className="number-pill">{story.sources.length}</span></h4>
            <ul className="source-list">
              {story.sources.map((source) => (
                <li key={source.url}>
                  <a href={source.url} target="_blank" rel="noreferrer" title="Open source">
                    <span className={'source-icon tone-' + source.tone}><Newspaper size={15} aria-hidden="true" /></span>
                    <span><strong>{source.name}</strong><small>{source.role === 'opinion' ? 'Opinion: ' : ''}{source.title}</small></span>
                    <ExternalLink className="source-arrow" size={14} aria-hidden="true" />
                  </a>
                </li>
              ))}
            </ul>
          </section>
          {story.opinions.length > 0 && (
            <section className="detail-section opinions" aria-label="Attributed opinions">
              <h4>Opinions <span className="number-pill">{story.opinions.length}</span></h4>
              {story.opinions.map((opinion, index) => (
                <blockquote key={opinion.url + ':' + index}>
                  <p>{opinion.author ? opinion.text : '“' + opinion.text + '”'}</p>
                  {opinion.quote && <p>“{opinion.quote}”</p>}
                  <footer>
                    <span className="avatar" aria-hidden="true">{(opinion.author ?? opinion.name).split(/\s+/).slice(0, 2).map((word) => word[0]).join('')}</span>
                    <span><a href={opinion.url} target="_blank" rel="noreferrer">{opinion.author ?? opinion.name} <ExternalLink size={11} aria-hidden="true" /></a><small>{opinion.role ?? 'Tracked source'}</small></span>
                  </footer>
                </blockquote>
              ))}
            </section>
          )}
        </div>
      </div>
    </aside>
  );
}
