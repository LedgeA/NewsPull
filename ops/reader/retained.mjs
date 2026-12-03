export const retainedColumns = {
  articles: ['id', 'url', 'title', 'published_ms', 'edition', 'expires_ms', 'captured_ms', 'fingerprint', 'source_id', 'source_name',
    'author', 'source_kind', 'individual', 'published_day', 'publication_earliest_ms', 'publication_latest_ms'],
  sources: ['id', 'name', 'kind', 'url', 'individual', 'enabled'],
  stories: ['id', 'headline', 'brief', 'genres_json', 'reviewed_fingerprint', 'edition', 'surfaced_edition', 'published_ms',
    'source_revision', 'related_story_id', 'uncertainty_json', 'historical_brief'],
  story_sources: ['story_id', 'article_id', 'role', 'reviewed_fingerprint'],
  story_editions: ['story_id', 'edition'],
  story_opinions: ['story_id', 'article_id', 'ordinal', 'author', 'text', 'quote'],
  story_evidence: ['story_id', 'ordinal', 'article_id', 'fingerprint', 'span_start', 'span_end'],
  reading_state: ['story_id', 'is_read', 'seen_revision'],
  article_research_refs: ['article_id', 'fingerprint', 'identifier'],
  editorial_groups: ['id', 'anchor_title', 'embedding_json', 'updated_ms'],
  editorial_terms: ['term', 'story_id', 'updated_ms'],
  research_papers: ['id'],
  research_identifiers: ['identifier', 'paper_id'],
  research_observations: ['observation_key', 'paper_id', 'kind', 'event_ms', 'latest_ms', 'edition', 'payload'],
};
export const publishedGroupReferences = { editorial_groups: 'id', editorial_terms: 'story_id' };
