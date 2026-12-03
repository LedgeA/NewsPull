import type { Database } from '../platform.ts';
import { arxivId, clean, doiId, TOPICS } from './evidence.ts';
import type { EventEvidence, EventKind, Identifier, PaperEvidence, Topic } from './evidence.ts';

export interface ResearchPaper {
  id: string;
  title: string;
  authors: string[];
  abstract: string;
  publishedMs: number;
  eventKind: EventKind;
  eventDate?: string;
  sourceUrl: string;
  sourceName: string;
  readUrl: string;
  status: 'preprint' | 'accepted' | 'published';
  venue: string | null;
  topics: Topic[];
  arxiv?: string;
  doi?: string;
  codeUrl?: string;
  storyId?: string;
}

export interface Observation {
  paper: PaperEvidence;
  event?: EventEvidence;
  edition?: string;
  observedMs: number;
}

const store = `INSERT INTO research_observations (observation_key, kind, event_ms, latest_ms, edition, payload)
  SELECT value->>'key', value->>'kind', (value->>'ms')::bigint,
    (value->>'latestMs')::bigint, value->>'edition', value->>'payload'
  FROM jsonb_array_elements(?1::jsonb) item(value)
  WHERE value->>'kind' <> 'metadata' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(value->'payload'->'identifiers') ids(identifier)
      JOIN research_identifiers i USING (identifier)
  )
  ON CONFLICT(observation_key) DO UPDATE SET edition = excluded.edition
    WHERE research_observations.edition IS NULL AND excluded.edition IS NOT NULL`;

export async function persistObservations(db: Database, rows: Observation[]) {
  const encoder = new TextEncoder();
  const statements: ReturnType<Database['prepare']>[] = [];
  const values = new Map<string, string>();
  let bytes = 2;
  let skipped = 0;
  const flush = () => {
    if (values.size) statements.push(db.prepare(store).bind(`[${[...values.values()].join(',')}]`));
    values.clear();
    bytes = 2;
  };
  // Metadata can attach to an announcement discovered in the same response.
  const ordered = [...rows.filter((row) => row.event), ...rows.filter((row) => !row.event)];
  let storingEvents = true;
  for (const { paper, event, edition, observedMs } of ordered) {
    if (!event && storingEvents) {
      flush();
      storingEvents = false;
    }
    const kind = event?.kind ?? 'metadata';
    const ms = event?.ms ?? observedMs;
    const key = JSON.stringify([kind, ms, paper.identifiers, paper.revision, paper.topics]);
    const value = JSON.stringify({ key, kind, ms, latestMs: event?.latestMs ?? ms, edition,
      payload: { ...paper, eventUrl: event?.url, eventDate: event?.date } });
    const size = encoder.encode(value).byteLength + 1;
    if (size + 2 > 85_000) { skipped++; continue; }
    if (values.size && (bytes + size > 85_000 || values.size >= 32)) flush();
    if (!values.has(key) || edition) values.set(key, value);
    bytes += size;
  }
  flush();
  // Take the identity trigger's lock before INSERT takes its statement snapshot.
  // Metadata can then see identifiers committed by a concurrent announcement.
  if (statements.length) await db.batch([db.prepare('SELECT pg_advisory_xact_lock(18493, 1)'), ...statements]);
  return skipped;
}

export function identityFromUrl(value: string): Identifier | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    if (url.host === 'arxiv.org' || url.host === 'www.arxiv.org') {
      const match = arxivId(`https://arxiv.org${url.pathname}`);
      return match && `arxiv:${match.id}`;
    }
    if (url.host === 'doi.org' || url.host === 'dx.doi.org') {
      const match = doiId(decodeURIComponent(url.pathname.slice(1)));
      return match ? `doi:${match}` : undefined;
    }
    if (url.host === 'openreview.net' && ['/forum', '/pdf'].includes(url.pathname)) {
      const id = url.searchParams.get('id');
      if (id && /^[a-zA-Z0-9_-]{8,32}$/.test(id)) return `openreview:${id}`;
    }
  } catch { /* A malformed source link is not paper evidence. */ }
  return undefined;
}

async function storyEvidence(db: Database, edition: string) {
  const { results: direct } = await db.prepare(`SELECT ref.identifier,link.story_id
    FROM research_observations o JOIN research_identifiers i ON i.paper_id=o.paper_id
    JOIN article_research_refs ref ON ref.identifier=i.identifier
    JOIN story_sources link ON link.article_id=ref.article_id AND link.reviewed_fingerprint=ref.fingerprint AND link.role='news'
    JOIN stories s ON s.id=link.story_id WHERE o.edition=?1
    GROUP BY ref.identifier,link.story_id,s.id ORDER BY s.published_ms DESC,s.id LIMIT 400`)
    .bind(edition).all<{ identifier: Identifier; story_id: string }>();
  const { results } = await db.prepare(`
    SELECT s.id, a.url, a.title
    FROM story_sources ss JOIN stories s ON s.id = ss.story_id JOIN articles a ON a.id = ss.article_id
    WHERE a.url ILIKE 'http%://arxiv.org/%' OR a.url ILIKE 'http%://www.arxiv.org/%'
       OR a.url ILIKE 'http%://openreview.net/%' OR a.url ILIKE 'http%://doi.org/%' OR a.url ILIKE 'http%://dx.doi.org/%'
       OR a.title ILIKE '%arxiv:%' OR a.title ILIKE '%doi:%'
       OR a.title ILIKE '%arxiv.org/%' OR a.title ILIKE '%doi.org/%' OR a.title ILIKE '%openreview.net/%'
    ORDER BY s.published_ms DESC, s.id ASC, a.id ASC LIMIT 400`).all<{ id: string; url: string; title: string }>();
  const links = new Map<Identifier, string>();
  for (const { identifier, story_id } of direct) if (!links.has(identifier)) links.set(identifier, story_id);
  for (const { id, url, title } of results) {
    const source = identityFromUrl(url);
    if (source && !links.has(source)) links.set(source, id);
    for (const match of title.matchAll(/\b(?:(arxiv|doi):\s*|https?:\/\/(?:www\.)?(?:arxiv\.org|openreview\.net|(?:dx\.)?doi\.org)\/)[^\s<>"']+/gi)) {
      const reference = match[0].replace(/[.,;!)\]}]+$/, '');
      let identity: Identifier | undefined;
      if (match[1]?.toLowerCase() === 'arxiv') {
        const arxiv = arxivId(reference.replace(/:\s+/, ':'));
        if (arxiv) identity = `arxiv:${arxiv.id}`;
      } else if (match[1]) {
        const doi = doiId(reference);
        if (doi) identity = `doi:${doi}`;
      } else identity = identityFromUrl(reference);
      if (identity && !links.has(identity)) links.set(identity, id);
    }
  }
  return JSON.stringify([...links]);
}

interface ResearchRow {
  id: string;
  metadata: string;
  kind: EventKind;
  event_ms: number;
  event_date: string | null;
  publication_status: ResearchPaper['status'];
  story_id: string | null;
  identifiers: string;
  topics: string;
  code_url: string | null;
}

const selection = `WITH
  edition_events AS (
    SELECT paper_id, kind, event_ms, payload::jsonb->>'eventDate' AS event_date,
      row_number() OVER (PARTITION BY paper_id ORDER BY
        CASE kind WHEN 'publication' THEN 2 WHEN 'acceptance' THEN 1 ELSE 0 END DESC, event_ms DESC, observation_key ASC) AS priority
    FROM research_observations WHERE edition = ?1
  ),
  observations AS (
    SELECT o.paper_id, o.kind, o.payload,
      row_number() OVER (PARTITION BY o.paper_id ORDER BY
        CASE o.kind WHEN 'publication' THEN 2 WHEN 'acceptance' THEN 1 ELSE 0 END DESC,
        coalesce((o.payload::jsonb->>'revision')::bigint, 0) DESC, o.event_ms DESC, o.observation_key ASC) AS priority
    FROM edition_events e JOIN research_observations o ON o.paper_id = e.paper_id WHERE e.priority = 1
  ),
  eligible AS (
    SELECT o.paper_id, o.payload, o.kind,
      (SELECT jsonb_agg(identifier ORDER BY identifier) FROM research_identifiers i WHERE i.paper_id = o.paper_id) AS identifiers
    FROM observations o WHERE o.priority = 1
  ),
  ranked AS (
    SELECT e.paper_id AS id, p.payload AS metadata, e.kind, e.event_ms, e.event_date, p.identifiers::text AS identifiers,
      CASE p.kind WHEN 'publication' THEN 'published' WHEN 'acceptance' THEN 'accepted' ELSE 'preprint' END AS publication_status,
      (SELECT link.value->>1 FROM jsonb_array_elements(?3::jsonb) WITH ORDINALITY link(value, ordinal)
        WHERE link.value->>0 IN (SELECT jsonb_array_elements_text(p.identifiers)) ORDER BY link.ordinal LIMIT 1) AS story_id,
      (SELECT coalesce(jsonb_agg(DISTINCT topic.value), '[]'::jsonb)::text FROM research_observations o
        CROSS JOIN LATERAL jsonb_array_elements_text(o.payload::jsonb->'topics') topic(value)
        WHERE o.paper_id = e.paper_id) AS topics,
      (SELECT o.payload::jsonb->>'codeUrl' FROM observations o
        WHERE o.paper_id = e.paper_id AND o.payload::jsonb->>'codeUrl' IS NOT NULL ORDER BY o.priority LIMIT 1) AS code_url
    FROM edition_events e JOIN eligible p ON e.paper_id = p.paper_id WHERE e.priority = 1
      AND (?2 = '' OR strpos(lower(p.identifiers::text), ?2) > 0 OR strpos(lower(concat_ws(' ',
        p.payload::jsonb->>'title', p.payload::jsonb->>'authors', p.payload::jsonb->>'abstract',
        p.payload::jsonb->>'topics', p.payload::jsonb->>'sourceName', p.payload::jsonb->>'venue',
        CASE p.kind WHEN 'publication' THEN 'published' WHEN 'acceptance' THEN 'accepted' ELSE 'preprint' END
      )), ?2) > 0)
  )
  SELECT * FROM ranked ORDER BY
    story_id IS NOT NULL DESC, CASE publication_status WHEN 'published' THEN 2 WHEN 'accepted' THEN 1 ELSE 0 END DESC,
    code_url IS NOT NULL DESC, event_ms DESC,
    (ranked.identifiers::jsonb->>0) ASC, id ASC LIMIT ?4`;

export async function readResearch(db: Database, edition: string, query = ''): Promise<ResearchPaper[]> {
  const match = arxivId(query)?.id ?? doiId(query) ?? clean(query, 200).toLowerCase();
  const links = await storyEvidence(db, edition);
  const { results } = await db.prepare(selection).bind(edition, match, links, match ? 25 : 5).all<ResearchRow>();
  return results.map((row) => {
    const metadata = JSON.parse(row.metadata) as PaperEvidence;
    const identifiers = JSON.parse(row.identifiers) as Identifier[];
    const topics = JSON.parse(row.topics) as Topic[];
    return { id: row.id, title: metadata.title, authors: metadata.authors, abstract: metadata.abstract,
      publishedMs: row.event_date ? Date.parse(`${row.event_date}T00:00:00Z`) : row.event_ms, eventKind: row.kind,
      eventDate: row.event_date ?? undefined, sourceUrl: metadata.sourceUrl, sourceName: metadata.sourceName, readUrl: metadata.readUrl,
      status: row.publication_status, venue: metadata.venue ?? null, topics: TOPICS.filter((topic) => topics.includes(topic)),
      arxiv: identifiers.find((id) => id.startsWith('arxiv:'))?.slice(6), doi: identifiers.find((id) => id.startsWith('doi:'))?.slice(4),
      codeUrl: row.code_url ?? undefined, storyId: row.story_id ?? undefined };
  });
}
