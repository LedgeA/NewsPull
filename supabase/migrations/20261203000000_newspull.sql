-- Initialize the private NewsPull schema in a single transaction.
CREATE SCHEMA newspull;
REVOKE ALL ON SCHEMA newspull FROM PUBLIC;
SET LOCAL search_path = newspull, pg_catalog;

CREATE TABLE refresh_runs (
  id TEXT PRIMARY KEY,
  edition TEXT NOT NULL,
  cutoff_ms BIGINT NOT NULL,
  queued_ms BIGINT NOT NULL,
  completed_ms BIGINT,
  error TEXT,
  started_ms BIGINT
);

CREATE INDEX refresh_runs_recent ON refresh_runs (queued_ms DESC);

CREATE TABLE owner_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_ms BIGINT NOT NULL
);

CREATE INDEX owner_sessions_expiry ON owner_sessions (expires_ms);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  individual INTEGER NOT NULL CHECK (individual IN (0, 1)),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
);

CREATE TABLE articles (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  published_ms BIGINT NOT NULL,
  edition TEXT NOT NULL,
  expires_ms BIGINT,
  captured_ms BIGINT,
  fingerprint TEXT,
  source_id TEXT NOT NULL DEFAULT 'cloudflare-blog',
  source_name TEXT NOT NULL DEFAULT 'Cloudflare Blog',
  author TEXT,
  source_kind TEXT NOT NULL DEFAULT 'article',
  individual INTEGER NOT NULL DEFAULT 0,
  published_day TEXT,
  publication_earliest_ms BIGINT,
  publication_latest_ms BIGINT
);

CREATE INDEX articles_expiry ON articles (expires_ms) WHERE expires_ms IS NOT NULL;

CREATE TABLE article_text (
  article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
  body TEXT NOT NULL
);

CREATE TABLE stories (
  id TEXT PRIMARY KEY REFERENCES articles(id),
  headline TEXT NOT NULL,
  brief TEXT NOT NULL,
  genres_json TEXT NOT NULL,
  reviewed_fingerprint TEXT NOT NULL,
  edition TEXT NOT NULL,
  surfaced_edition TEXT NOT NULL,
  published_ms BIGINT NOT NULL,
  source_revision INTEGER NOT NULL DEFAULT 0,
  related_story_id TEXT REFERENCES stories(id) DEFERRABLE INITIALLY DEFERRED,
  uncertainty_json TEXT NOT NULL DEFAULT '[]',
  historical_brief TEXT
);

CREATE INDEX stories_recent ON stories (published_ms DESC, id DESC);

CREATE TABLE reading_state (
  story_id TEXT PRIMARY KEY REFERENCES stories(id) ON DELETE CASCADE,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  seen_revision INTEGER NOT NULL DEFAULT 0 CHECK (seen_revision >= 0)
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('collect', 'discover', 'extract', 'research', 'screen', 'brief')),
  target_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL DEFAULT '',
  due_ms BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until_ms BIGINT,
  done_ms BIGINT,
  error TEXT
);

CREATE INDEX jobs_due ON jobs (due_ms, id) WHERE done_ms IS NULL;

CREATE TABLE model_usage (
  model TEXT NOT NULL,
  bucket TEXT NOT NULL,
  calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  PRIMARY KEY (model, bucket)
);

CREATE TABLE refresh_work (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES refresh_runs(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('discover', 'extract', 'research')),
  payload TEXT,
  captured_ms BIGINT,
  payload_expires_ms BIGINT,
  outcome TEXT CHECK (outcome IN ('captured', 'skipped', 'held'))
);

CREATE INDEX refresh_work_run ON refresh_work(run_id, kind, source_id);

CREATE INDEX refresh_payload_expiry ON refresh_work(payload_expires_ms) WHERE payload IS NOT NULL;

CREATE TABLE source_reports (
  run_id TEXT NOT NULL REFERENCES refresh_runs(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ok', 'partial', 'held')),
  detail TEXT,
  discovered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, source_id)
);

CREATE TABLE story_sources (
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  article_id TEXT NOT NULL UNIQUE REFERENCES articles(id),
  role TEXT NOT NULL CHECK (role IN ('news', 'opinion')),
  reviewed_fingerprint TEXT NOT NULL,
  PRIMARY KEY (story_id, article_id)
);

CREATE TABLE story_editions (
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  edition TEXT NOT NULL,
  PRIMARY KEY (story_id, edition)
);

CREATE INDEX story_editions_week ON story_editions (edition, story_id);

CREATE TABLE story_opinions (
  story_id TEXT NOT NULL,
  article_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  quote TEXT,
  PRIMARY KEY (story_id, article_id, ordinal),
  FOREIGN KEY (story_id, article_id) REFERENCES story_sources(story_id, article_id) ON DELETE CASCADE
);

CREATE TABLE story_evidence (
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  article_id TEXT NOT NULL REFERENCES articles(id),
  fingerprint TEXT NOT NULL,
  span_start INTEGER NOT NULL,
  span_end INTEGER NOT NULL,
  PRIMARY KEY (story_id, ordinal)
);

CREATE TABLE editorial_groups (
  id TEXT PRIMARY KEY REFERENCES articles(id),
  related_story_id TEXT REFERENCES editorial_groups(id) DEFERRABLE INITIALLY DEFERRED,
  anchor_title TEXT NOT NULL,
  embedding_json TEXT,
  updated_ms BIGINT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  published_revision INTEGER NOT NULL DEFAULT 0,
  publish_token TEXT
);

CREATE INDEX editorial_groups_recent ON editorial_groups (updated_ms DESC, id);

CREATE TABLE editorial_terms (
  term TEXT NOT NULL,
  story_id TEXT NOT NULL REFERENCES editorial_groups(id) ON DELETE CASCADE,
  updated_ms BIGINT NOT NULL,
  PRIMARY KEY (term, story_id)
);

CREATE INDEX editorial_terms_recent ON editorial_terms (term, updated_ms DESC, story_id);

CREATE TABLE editorial_items (
  article_id TEXT PRIMARY KEY REFERENCES articles(id),
  story_id TEXT NOT NULL REFERENCES editorial_groups(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('news', 'opinion')),
  fingerprint TEXT NOT NULL,
  block_start INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX editorial_items_story ON editorial_items (story_id, article_id);

CREATE TABLE editorial_prior_evidence (
  article_id TEXT PRIMARY KEY REFERENCES articles(id),
  fingerprint TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  expires_ms BIGINT NOT NULL
);

CREATE INDEX editorial_prior_expiry ON editorial_prior_evidence (expires_ms);

CREATE TABLE editorial_catalog (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  change_token TEXT
);

INSERT INTO editorial_catalog (id, revision) VALUES (1, 0);

CREATE TABLE model_backoff (
  model TEXT PRIMARY KEY,
  resume_ms BIGINT NOT NULL
);

CREATE TABLE research_papers (
  id TEXT PRIMARY KEY,
  created_order BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE
);

CREATE TABLE research_identifiers (
  identifier TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES research_papers(id)
);

CREATE INDEX research_identifiers_paper ON research_identifiers (paper_id, identifier);

CREATE TABLE research_observations (
  observation_key TEXT PRIMARY KEY,
  paper_id TEXT REFERENCES research_papers(id),
  kind TEXT NOT NULL CHECK (kind IN ('announcement', 'acceptance', 'publication', 'metadata')),
  event_ms BIGINT NOT NULL,
  latest_ms BIGINT NOT NULL CHECK (latest_ms >= event_ms),
  edition TEXT,
  payload TEXT NOT NULL CHECK (jsonb_typeof(payload::jsonb) = 'object')
);

CREATE INDEX research_observations_edition ON research_observations (edition, paper_id);

CREATE INDEX research_observations_paper ON research_observations (paper_id);

CREATE TABLE research_iclr_scans (
  edition TEXT NOT NULL,
  venue TEXT NOT NULL,
  after_id TEXT,
  PRIMARY KEY (edition, venue)
);

CREATE TABLE article_research_refs (
  article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  identifier TEXT NOT NULL,
  PRIMARY KEY (article_id,fingerprint,identifier)
);

CREATE INDEX article_research_identifier ON article_research_refs(identifier,article_id,fingerprint);

CREATE TABLE editorial_screen_cache (
  article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('news', 'opinion', 'other')),
  block_start INTEGER NOT NULL CHECK (block_start >= 0),
  embedding_json TEXT,
  checked_revision INTEGER,
  confirmation_json TEXT
);

CREATE TABLE reader_genres (name TEXT PRIMARY KEY);
CREATE UNIQUE INDEX reader_genres_folded_name ON reader_genres (lower(name));

CREATE FUNCTION collect_reader_genres() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, newspull AS $$
BEGIN
  INSERT INTO reader_genres(name)
  SELECT genre #>> '{}' FROM jsonb_array_elements(NEW.genres_json::jsonb) AS g(genre)
  WHERE jsonb_typeof(genre) = 'string'
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE TRIGGER reader_genres_changed AFTER INSERT OR UPDATE OF genres_json ON stories
FOR EACH ROW EXECUTE FUNCTION collect_reader_genres();

CREATE VIEW story_search_documents AS
SELECT s.id AS story_id, concat_ws(' ', s.headline, s.brief, s.historical_brief, s.genres_json,
  (SELECT string_agg(concat_ws(' ', a.title, a.url, a.source_name), ' ' ORDER BY a.id)
   FROM story_sources l JOIN articles a ON a.id = l.article_id WHERE l.story_id = s.id),
  (SELECT string_agg(concat_ws(' ', o.author, o.text, o.quote), ' ' ORDER BY o.article_id, o.ordinal)
   FROM story_opinions o WHERE o.story_id = s.id)) AS content
FROM stories s;

-- Fold accents for prefix searches in the story archive.
CREATE FUNCTION search_fold(value TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT lower(normalize(regexp_replace(normalize(value, NFD), U&'([A-Za-z])[\0300-\036f]+', '\1', 'g'), NFC))
$$;

CREATE TABLE story_search (
  story_id TEXT PRIMARY KEY REFERENCES stories(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  document TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('pg_catalog.simple'::regconfig, regexp_replace(search_fold(content), '[^[:alnum:]]+', ' ', 'g'))
  ) STORED
);
CREATE INDEX story_search_document ON story_search USING GIN(document);

CREATE FUNCTION expire_screen_cache() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, newspull AS $$
BEGIN
  DELETE FROM editorial_screen_cache WHERE article_id = OLD.article_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER editorial_screen_cache_expire AFTER DELETE ON article_text
FOR EACH ROW EXECUTE FUNCTION expire_screen_cache();

-- Concurrent bridge observations can share identifiers transitively. Serialize before
-- either session acquires observation row locks, including on the conflict-update path.
CREATE FUNCTION lock_research_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, newspull AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(18493, 1);
  RETURN NULL;
END;
$$;
CREATE TRIGGER research_identity_write BEFORE INSERT ON research_observations
FOR EACH STATEMENT EXECUTE FUNCTION lock_research_identity();

CREATE FUNCTION attach_research_observation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, newspull AS $$
DECLARE
  ids TEXT[];
  joined_papers TEXT[];
  canonical TEXT;
BEGIN
  SELECT array_agg(identifier ORDER BY ordinal) INTO ids
  FROM jsonb_array_elements_text(NEW.payload::jsonb -> 'identifiers') WITH ORDINALITY AS i(identifier, ordinal);
  IF ids[1] IS NULL THEN RAISE EXCEPTION 'Research observation requires an identifier'; END IF;

  SELECT array_agg(p.id ORDER BY p.created_order) INTO joined_papers
  FROM research_papers p WHERE p.id IN (SELECT paper_id FROM research_identifiers WHERE identifier = ANY(ids));
  canonical := coalesce(joined_papers[1], ids[1]);
  IF joined_papers IS NULL THEN
    INSERT INTO research_papers(id) VALUES(canonical) ON CONFLICT DO NOTHING;
  ELSIF cardinality(joined_papers) > 1 THEN
    UPDATE research_observations SET paper_id = canonical
    WHERE paper_id = ANY(joined_papers) AND paper_id <> canonical;
    UPDATE research_identifiers SET paper_id = canonical
    WHERE paper_id = ANY(joined_papers) AND paper_id <> canonical;
  END IF;
  INSERT INTO research_identifiers(identifier, paper_id)
  SELECT unnest(ids), canonical ON CONFLICT DO NOTHING;
  UPDATE research_observations SET paper_id = canonical WHERE observation_key = NEW.observation_key;
  RETURN NULL;
END;
$$;
-- Resolve paper identity when the observation has no assigned paper.
CREATE TRIGGER research_attach_observation AFTER INSERT ON research_observations
FOR EACH ROW WHEN (NEW.paper_id IS NULL) EXECUTE FUNCTION attach_research_observation();

REVOKE ALL ON ALL TABLES IN SCHEMA newspull FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA newspull FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA newspull FROM PUBLIC;
