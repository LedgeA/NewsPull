import { collectionWindow } from '../src/shared/manila.ts';
import { confirmCandidate, draftBrief, embedDescription, resolveCandidate, screenArticle } from './gemini.ts';
import type { Candidate, GeminiOptions, SourceInput } from './gemini.ts';
import { EDITORIAL_KINDS, RetryJob, consumeJobs, notify } from './jobs.ts';
import type { Job } from './jobs.ts';
import type { Database, Queue, QueueBatch } from './platform.ts';

export interface EditorialEnvironment {
  DB: Database;
  EDITORIAL_QUEUE: Queue;
  GEMINI_API_KEY?: string;
}

const ownsLease = `EXISTS (SELECT 1 FROM jobs WHERE id = ?4 AND lease = ?5 AND lease_until_ms > ?3 AND done_ms IS NULL FOR SHARE)`;
const waitingOpinion = 'Opinion awaiting matching story';
const batchSize = 7;
const dayMs = 86_400_000;

interface Article {
  id: string;
  title: string;
  body: string;
  published_ms: number;
  source_name: string;
  author: string | null;
  individual: number;
  verdict: 'news' | 'opinion' | 'other' | null;
  block_start: number | null;
  embedding_json: string | null;
  checked_revision: number | null;
  confirmation_json: string | null;
}

interface ScreenCache {
  verdict: NonNullable<Article['verdict']>;
  blockStart: number;
  embedding: string | null;
  checkedRevision: number | null;
  confirmation: string | null;
}

type CachedConfirmation = { snapshot: string; result: Awaited<ReturnType<typeof confirmCandidate>> };

interface StoredItem {
  story_id: string;
  latest_fingerprint: string;
  reviewed_fingerprint: string | null;
  role: SourceInput['role'];
  excerpt: string | null;
  headline: string | null;
  brief: string | null;
}

interface Group {
  id: string;
  anchor_title: string;
  embedding_json: string | null;
  updated_ms: number;
  headline: string | null;
  brief: string | null;
  archive_terms: number;
}

function titleTerms(text: string) {
  return new Set(text.toLocaleLowerCase('en').match(/[\p{L}\p{N}][\p{L}\p{N}.-]{2,}/gu)
    ?.filter((word) => !['the', 'and', 'for', 'with', 'from', 'new', 'how', 'this', 'launches', 'announces', 'what'].includes(word)) ?? []);
}

function semanticSimilarity(vector: number[], cached: string | null) {
  if (!cached) return 0;
  const other = JSON.parse(cached) as number[];
  if (other.length !== vector.length) return 0;
  let product = 0;
  let left = 0;
  let right = 0;
  for (let index = 0; index < vector.length; index++) {
    product += vector[index] * other[index];
    left += vector[index] ** 2;
    right += other[index] ** 2;
  }
  return product / Math.sqrt(left * right);
}

async function findCandidates(db: Database, article: Article, vector: number[], now: number) {
  // Bound the semantic scan, while letting older stories with shared title terms enter the shortlist.
  const { results: groups } = await db.prepare(`WITH shortlist AS MATERIALIZED (
    SELECT id FROM editorial_groups ORDER BY updated_ms DESC, id LIMIT 36
  ), archive_matches AS MATERIALIZED (
    SELECT matches.story_id AS id, count(*) AS hits
    FROM jsonb_array_elements_text(?1::jsonb) keywords(value) CROSS JOIN LATERAL (
      SELECT story_id FROM editorial_terms terms WHERE terms.term = keywords.value
        AND terms.story_id NOT IN (SELECT id FROM shortlist)
      ORDER BY updated_ms DESC, story_id LIMIT 4
    ) matches GROUP BY matches.story_id
  ), matching_ids AS (SELECT id FROM shortlist UNION SELECT id FROM archive_matches)
  SELECT g.id, g.anchor_title, g.embedding_json, g.updated_ms, s.headline, s.brief, COALESCE(a.hits, 0) AS archive_terms
    FROM matching_ids m JOIN editorial_groups g USING (id) LEFT JOIN stories s USING (id) LEFT JOIN archive_matches a USING (id)`)
    .bind(JSON.stringify([...titleTerms(article.title)].slice(0, 12))).all<Group>();

  const terms = titleTerms(article.title);
  const ranked = groups.flatMap((group) => {
    const knownTerms = titleTerms(`${group.anchor_title} ${group.headline ?? ''}`);
    const shared = Math.max(group.archive_terms, [...terms].filter((term) => knownTerms.has(term)).length);
    const similarity = semanticSimilarity(vector, group.embedding_json);
    if (similarity < 0.76 && shared < 2 && !(shared > 0 && similarity >= 0.6)) return [];
    const days = Math.abs(article.published_ms - group.updated_ms) / dayMs;
    return [{ group, rank: similarity + Math.min(shared, 4) * 0.08 + 0.08 / (1 + days / 7) }];
  }).sort((left, right) => right.rank - left.rank || left.group.id.localeCompare(right.group.id)).slice(0, 3);

  if (!ranked.length) return [];
  const { results: excerpts } = await db.prepare(`SELECT g.id, (
    SELECT substr(t.body, e.block_start + 1, 900) FROM editorial_items e
    JOIN articles a ON a.id = e.article_id AND a.fingerprint = e.fingerprint
    JOIN article_text t ON t.article_id = a.id
    WHERE e.story_id = g.id AND a.expires_ms > ?2 AND e.role = 'news'
    ORDER BY a.published_ms DESC, a.id LIMIT 1
  ) AS text FROM jsonb_array_elements_text(?1::jsonb) ids(value) JOIN editorial_groups g ON g.id = ids.value`)
    .bind(JSON.stringify(ranked.map(({ group }) => group.id)), now).all<{ id: string; text: string | null }>();
  const active = new Map(excerpts.map(({ id, text }) => [id, text]));
  return ranked.flatMap(({ group }) => {
    const current = active.get(group.id);
    const text = current ?? group.brief?.slice(0, 900);
    return text ? [{ id: group.id, title: group.headline ?? group.anchor_title, text, historical: !current }] : [];
  });
}

async function checkpointScreen(db: Database, job: Job, cache: ScreenCache) {
  const saved = await db.prepare(`INSERT INTO editorial_screen_cache
    (article_id, fingerprint, verdict, block_start, embedding_json, checked_revision, confirmation_json)
    SELECT a.id, a.fingerprint, ?6, ?7, ?8, ?9, ?10 FROM articles a JOIN article_text t ON t.article_id = a.id
    WHERE a.id = ?1 AND a.fingerprint = ?2 AND a.expires_ms > ?3 AND ${ownsLease} FOR SHARE OF a, t
    ON CONFLICT (article_id) DO UPDATE SET fingerprint = excluded.fingerprint, verdict = excluded.verdict,
      block_start = excluded.block_start, embedding_json = excluded.embedding_json, checked_revision = excluded.checked_revision,
      confirmation_json = excluded.confirmation_json`)
    .bind(job.target_id, job.fingerprint, Date.now(), job.id, job.lease, cache.verdict, cache.blockStart,
      cache.embedding, cache.checkedRevision, cache.confirmation).run();
  return saved.meta.changes === 1;
}

async function candidateSnapshot(candidates: Candidate[]) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(candidates)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function screen(env: EditorialEnvironment, job: Job, options: GeminiOptions) {
  const { DB: db } = env;
  const now = Date.now();
  const article = await db.prepare(`SELECT a.id, a.title, a.published_ms, a.source_name, a.author, a.individual,
      c.verdict, c.block_start, c.embedding_json, c.checked_revision, c.confirmation_json,
      substr(t.body, COALESCE(c.block_start, 0) + 1, CASE WHEN c.verdict IS NULL THEN 10400 ELSE 2600 END) AS body
    FROM articles a JOIN article_text t ON a.id = t.article_id
    LEFT JOIN editorial_screen_cache c ON c.article_id = a.id AND c.fingerprint = a.fingerprint
    WHERE a.id = ?1 AND a.fingerprint = ?2 AND a.expires_ms > ?3`)
    .bind(job.target_id, job.fingerprint, now).first<Article>();
  if (!article) return;

  const prior = await db.prepare(`SELECT e.story_id, e.fingerprint AS latest_fingerprint, s.reviewed_fingerprint, e.role,
    p.excerpt, g.headline, g.brief FROM editorial_items e
    LEFT JOIN story_sources s ON s.article_id = e.article_id
    LEFT JOIN editorial_prior_evidence p ON p.article_id = e.article_id AND p.fingerprint = s.reviewed_fingerprint AND p.expires_ms > ?2
    LEFT JOIN stories g ON g.id = e.story_id
    WHERE e.article_id = ?1`).bind(article.id, now).first<StoredItem>();
  if (prior?.latest_fingerprint === job.fingerprint) return;
  const classified = article.verdict === null ? await screenArticle(options, article)
    : { verdict: article.verdict, start: article.block_start!, text: article.body };
  const cache: ScreenCache = { verdict: classified.verdict, blockStart: classified.start, embedding: article.embedding_json,
    checkedRevision: article.checked_revision, confirmation: article.confirmation_json };
  if (article.verdict === null && !await checkpointScreen(db, job, cache)) return;
  if (cache.verdict === 'other') return;
  const role = cache.verdict;
  if (role === 'opinion' && (!article.individual || !article.author?.trim())) return;
  if (prior?.reviewed_fingerprint && prior.role !== role) return;
  const input: SourceInput = {
    sourceId: article.id, fingerprint: job.fingerprint, role, text: classified.text.slice(0, 2_600),
    title: article.title, author: article.author, individual: !!article.individual, sourceName: article.source_name,
  };

  const { revision: catalogRevision } = (await db.prepare('SELECT revision FROM editorial_catalog WHERE id = 1')
    .first<{ revision: number }>())!;
  const waitForNews = async () => {
    if (cache.checkedRevision !== catalogRevision) {
      cache.checkedRevision = catalogRevision;
      if (!await checkpointScreen(db, job, cache)) return;
    }
    throw new RetryJob(1800, waitingOpinion);
  };
  let storyId = prior?.story_id ?? article.id;
  let relatedId: string | null = null;
  if (prior?.reviewed_fingerprint) {
    // Only factual additions can revive a URL already used in a published account.
    if (role !== 'news') return;
    const before = prior.excerpt?.slice(0, 900) ?? prior.brief?.slice(0, 900);
    if (!before) throw new RetryJob(1800, 'Previously accepted evidence unavailable');
    const previous = { storyId, excerpt: before, summary: prior.brief?.slice(0, 600) };
    const candidate = { id: storyId, title: prior.headline ?? article.title, text: before, historical: !prior.excerpt };
    const resolution = await resolveCandidate(options, input, [candidate], previous);
    if (resolution.action === 'defer') throw new RetryJob(1800, 'Uncertain article revision');
    if (resolution.action !== 'attach') return;
  } else if (!prior) {
    if (role === 'opinion' && cache.checkedRevision === catalogRevision) return waitForNews();
    let embedding: number[];
    if (cache.embedding) {
      embedding = JSON.parse(cache.embedding) as number[];
    } else {
      embedding = await embedDescription(options, `${article.title}\n${input.text.slice(0, 520)}`);
      cache.embedding = JSON.stringify(embedding);
      if (!await checkpointScreen(db, job, cache)) return;
    }
    const candidates = await findCandidates(db, article, embedding, now);
    if (!candidates.length && role === 'opinion') return waitForNews();
    if (candidates.length) {
      let confirmed = null;
      if (role === 'news') {
        const snapshot = await candidateSnapshot(candidates);
        const cached = cache.checkedRevision === catalogRevision && cache.confirmation
          ? JSON.parse(cache.confirmation) as CachedConfirmation : null;
        if (cached?.snapshot === snapshot) {
          confirmed = cached.result;
        } else {
          confirmed = await confirmCandidate(options, input, candidates);
          cache.checkedRevision = catalogRevision;
          cache.confirmation = JSON.stringify({ snapshot, result: confirmed });
          if (!await checkpointScreen(db, job, cache)) return;
        }
      }
      if (confirmed?.id) {
        storyId = confirmed.id;
      } else if (!confirmed?.unrelated) {
        const resolution = await resolveCandidate(options, input, candidates);
        if (resolution.action === 'reject') return;
        if (resolution.action === 'defer') {
          if (role === 'opinion') return waitForNews();
          throw new RetryJob(1800, 'Uncertain story match');
        }
        if (resolution.action === 'attach') storyId = resolution.storyId;
        if (resolution.action === 'linked') relatedId = resolution.storyId;
      }
    }
  }
  if (role === 'opinion' && storyId === article.id) return waitForNews();

  const stagedAt = Date.now();
  const staged = await db.batch([
    db.prepare(`UPDATE editorial_catalog SET revision = revision + 1, change_token = ?5
      WHERE id = 1 AND revision = ?6 AND ${ownsLease}
      AND EXISTS (SELECT 1 FROM articles a JOIN article_text t ON t.article_id = a.id
        WHERE a.id = ?1 AND a.fingerprint = ?2 AND a.expires_ms > ?3 FOR SHARE OF a, t)`)
      .bind(article.id, job.fingerprint, stagedAt, job.id, job.lease, catalogRevision),
    db.prepare(`INSERT INTO editorial_groups (id, related_story_id, anchor_title, embedding_json, updated_ms, revision)
      SELECT ?1, ?2, ?3, ?4, ?5, 1 FROM editorial_catalog WHERE id = 1 AND change_token = ?6
      ON CONFLICT (id) DO UPDATE SET revision = editorial_groups.revision + 1,
        updated_ms = GREATEST(editorial_groups.updated_ms, excluded.updated_ms),
        embedding_json = COALESCE(editorial_groups.embedding_json, excluded.embedding_json)`)
      .bind(storyId, relatedId, article.title, cache.embedding, article.published_ms, job.lease),
    db.prepare(`INSERT INTO editorial_items (article_id, story_id, role, fingerprint, block_start)
      SELECT ?1, ?2, ?3, ?4, ?5 FROM editorial_catalog WHERE id = 1 AND change_token = ?6
      ON CONFLICT (article_id) DO UPDATE SET role = excluded.role, fingerprint = excluded.fingerprint, block_start = excluded.block_start`)
      .bind(article.id, storyId, role, job.fingerprint, classified.start, job.lease),
    db.prepare(`INSERT INTO editorial_terms (term, story_id, updated_ms)
      SELECT keywords.value, ?1, ?3 FROM jsonb_array_elements_text(?2::jsonb) keywords(value)
      WHERE EXISTS (SELECT 1 FROM editorial_catalog WHERE id = 1 AND change_token = ?4)
      ON CONFLICT (term, story_id) DO UPDATE SET updated_ms = GREATEST(editorial_terms.updated_ms, excluded.updated_ms)`)
      .bind(storyId, JSON.stringify([...titleTerms(article.title)].slice(0, 12)), article.published_ms, job.lease),
    db.prepare(`INSERT INTO jobs (id, kind, target_id, fingerprint, due_ms)
      SELECT 'brief:' || g.id || ':' || g.revision, 'brief', g.id, CAST(g.revision AS TEXT), ?2
      FROM editorial_groups g, editorial_catalog c WHERE g.id = ?1 AND c.id = 1 AND c.change_token = ?3
      ON CONFLICT (id) DO NOTHING`).bind(storyId, stagedAt, job.lease),
  ]);
  if (!staged[0].meta.changes) {
    const current = await db.prepare('SELECT fingerprint FROM articles WHERE id = ?1 AND expires_ms > ?2')
      .bind(article.id, Date.now()).first<{ fingerprint: string }>();
    if (current?.fingerprint === job.fingerprint) throw new RetryJob(1, 'Story catalog changed while matching');
    return;
  }
  const group = await db.prepare('SELECT revision FROM editorial_groups WHERE id = ?1').bind(storyId).first<{ revision: number }>();
  if (group) await notify(env.EDITORIAL_QUEUE, 'brief', storyId, String(group.revision));
}

interface BriefGroup {
  revision: number;
  published_revision: number;
  related_story_id: string | null;
  headline: string | null;
  brief: string | null;
  historical_brief: string | null;
  genres_json: string | null;
  uncertainty_json: string | null;
  accepted_news: number;
}

interface BriefItem {
  article_id: string;
  fingerprint: string;
  role: SourceInput['role'];
  block_start: number;
  title: string;
  source_name: string;
  author: string | null;
  individual: number;
  edition: string;
  expires_ms: number;
  text: string;
  reviewed_fingerprint: string | null;
}

async function publish(env: EditorialEnvironment, job: Job, options: GeminiOptions) {
  const { DB: db } = env;
  const now = Date.now();
  const group = await db.prepare(`SELECT g.revision, g.published_revision, g.related_story_id,
    s.headline, s.brief, s.historical_brief, s.genres_json, s.uncertainty_json,
    (SELECT COUNT(*) FROM story_sources ss WHERE ss.story_id = g.id AND ss.role = 'news') AS accepted_news
    FROM editorial_groups g LEFT JOIN stories s ON s.id = g.id WHERE g.id = ?1`)
    .bind(job.target_id).first<BriefGroup>();
  if (!group || String(group.revision) !== job.fingerprint || group.published_revision >= group.revision) return;
  if (group.related_story_id && !await db.prepare('SELECT id FROM stories WHERE id = ?1').bind(group.related_story_id).first()) {
    throw new RetryJob(60, 'Linked story publication pending');
  }

  const { results: items } = await db.prepare(`WITH eligible AS MATERIALIZED (
    SELECT e.article_id, e.fingerprint, e.role, e.block_start, a.title, a.source_name, a.author, a.individual,
      a.edition, a.expires_ms, s.reviewed_fingerprint, a.published_ms
    FROM editorial_items e JOIN articles a ON a.id = e.article_id AND a.fingerprint = e.fingerprint
    JOIN article_text t ON t.article_id = a.id LEFT JOIN story_sources s ON s.article_id = a.id
    WHERE e.story_id = ?1 AND a.expires_ms > ?2
  ), pending AS (
    SELECT * FROM eligible WHERE reviewed_fingerprint IS NULL OR reviewed_fingerprint <> fingerprint
    ORDER BY role = 'news' DESC, published_ms, article_id LIMIT ?3
  ), accepted AS (
    SELECT * FROM eligible WHERE reviewed_fingerprint = fingerprint
    ORDER BY role = 'news' DESC, published_ms DESC, article_id LIMIT 3
  ), selected AS (SELECT * FROM pending UNION ALL SELECT * FROM accepted)
  SELECT selected.*, substr(t.body, selected.block_start + 1, 5200) AS text
  FROM selected JOIN article_text t ON t.article_id = selected.article_id`)
    .bind(job.target_id, now, batchSize).all<BriefItem>();
  const pending = items.filter((item) => item.reviewed_fingerprint !== item.fingerprint);
  if (!pending.length) return;
  const reviseFacts = pending.some(({ role }) => role === 'news');
  if (!group.brief && !reviseFacts) throw new RetryJob(60, 'Matching news publication pending');
  const sources = (reviseFacts ? items : pending).map((item): SourceInput => ({
    sourceId: item.article_id, fingerprint: item.fingerprint, title: item.title, sourceName: item.source_name,
    author: item.author, individual: !!item.individual, role: item.role, text: item.text,
  }));
  const history = group.headline && group.brief && group.genres_json
    ? { headline: group.headline, brief: group.brief, genres: JSON.parse(group.genres_json) as string[] } : undefined;
  const { results: genreRows } = reviseFacts ? await db.prepare('SELECT name AS genre FROM reader_genres ORDER BY lower(name), name LIMIT 120')
    .all<{ genre: string }>() : { results: [] };
  const result = await draftBrief(options, sources, pending.map((item) => item.article_id), genreRows.map(({ genre }) => genre), history);
  const publishedAt = Date.now();
  const edition = collectionWindow(publishedAt).edition;
  const tokenOwnsGroup = 'EXISTS (SELECT 1 FROM editorial_groups WHERE id = ?1 AND publish_token = ?2)';
  const pendingSnapshot = JSON.stringify(pending.map((item) => {
    const supportingSpan = result.evidence.find((reference) => reference.sourceId === item.article_id);
    const start = supportingSpan?.start ?? 0;
    return { id: item.article_id, fingerprint: item.fingerprint, role: item.role, edition: item.edition,
      expiresMs: item.expires_ms, excerpt: Array.from(item.text).slice(Math.max(0, start - 260), start + 640).join('') };
  }));
  const evidence = result.evidence.map((reference) => {
    const start = items.find(({ article_id }) => article_id === reference.sourceId)!.block_start;
    return { ...reference, start: reference.start + start, end: reference.end + start };
  });
  const sourceCount = pending.filter((item) => item.reviewed_fingerprint === null).length;
  const acceptedNewsInBatch = items.filter((item) => item.role === 'news' && item.reviewed_fingerprint === item.fingerprint).length;
  const priorContext = group.historical_brief?.split('\n\n') ?? [];
  if (reviseFacts && group.brief && group.accepted_news > acceptedNewsInBatch && !priorContext.includes(group.brief)) {
    priorContext.push(group.brief);
  }
  const [, published, ...publicationWrites] = await db.batch([
    // Screening changes the catalog before its group. Use the same lock order when publishing.
    db.prepare('SELECT id FROM editorial_catalog WHERE id = 1 FOR UPDATE'),
    db.prepare(`UPDATE editorial_groups SET publish_token = ?2, published_revision = revision
      WHERE id = ?1 AND revision = ?6 AND published_revision < revision AND ${ownsLease}
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(?7::jsonb) j(value) WHERE NOT EXISTS (
            SELECT 1 FROM articles a JOIN article_text t ON a.id = t.article_id JOIN editorial_items e ON e.article_id = a.id
            WHERE a.id = j.value->>'sourceId' AND a.fingerprint = j.value->>'fingerprint'
              AND e.fingerprint = a.fingerprint AND e.story_id = ?1 AND e.role = j.value->>'role'
              AND a.author IS NOT DISTINCT FROM j.value->>'author' AND (a.individual = 1) = (j.value->>'individual')::boolean
              AND a.expires_ms > ?3 FOR SHARE OF a, t, e
          )
        )`).bind(job.target_id, job.lease, publishedAt, job.id, job.lease, group.revision,
        JSON.stringify(sources.map(({ text: _, ...metadata }) => metadata))),
    db.prepare(`INSERT INTO stories (id, headline, brief, genres_json, reviewed_fingerprint, edition, surfaced_edition,
       published_ms, related_story_id, uncertainty_json, historical_brief)
      SELECT g.id, ?3, ?4, ?5, COALESCE((SELECT fingerprint FROM editorial_items WHERE article_id = g.id), a.fingerprint), a.edition,
        ?6, ?7, g.related_story_id, ?8, ?9
      FROM editorial_groups g JOIN articles a ON a.id = g.id WHERE g.id = ?1 AND g.publish_token = ?2
      ON CONFLICT (id) DO UPDATE SET headline = excluded.headline, brief = excluded.brief, genres_json = excluded.genres_json,
        reviewed_fingerprint = COALESCE((SELECT j.value->>'fingerprint' FROM jsonb_array_elements(?10::jsonb) j(value)
          WHERE j.value->>'id' = stories.id), stories.reviewed_fingerprint),
        surfaced_edition = excluded.surfaced_edition, published_ms = excluded.published_ms,
        uncertainty_json = excluded.uncertainty_json, historical_brief = excluded.historical_brief,
        source_revision = stories.source_revision + ?11`)
      .bind(job.target_id, job.lease, result.headline, result.brief, JSON.stringify(result.genres), edition, publishedAt,
        reviseFacts ? JSON.stringify(result.uncertainty) : group.uncertainty_json ?? '[]',
        priorContext.join('\n\n') || null, pendingSnapshot, sourceCount),
    db.prepare(`INSERT INTO story_sources (story_id, article_id, role, reviewed_fingerprint)
      SELECT ?1, value->>'id', value->>'role', value->>'fingerprint'
      FROM jsonb_array_elements(?3::jsonb) j(value) WHERE ${tokenOwnsGroup}
      ON CONFLICT (article_id) DO UPDATE SET reviewed_fingerprint = excluded.reviewed_fingerprint`)
      .bind(job.target_id, job.lease, pendingSnapshot),
    db.prepare(`INSERT INTO story_editions (story_id, edition)
      SELECT ?1, ?4 WHERE ${tokenOwnsGroup}
      UNION SELECT ?1, value->>'edition' FROM jsonb_array_elements(?3::jsonb) j(value) WHERE ${tokenOwnsGroup}
      ON CONFLICT DO NOTHING`).bind(job.target_id, job.lease, pendingSnapshot, edition),
    db.prepare(`DELETE FROM story_opinions WHERE story_id = ?1 AND ${tokenOwnsGroup}
      AND article_id IN (SELECT value->>'sourceId' FROM jsonb_array_elements(?3::jsonb) j(value))`)
      .bind(job.target_id, job.lease, JSON.stringify(result.opinions)),
    db.prepare(`INSERT INTO story_opinions (story_id, article_id, ordinal, author, text, quote)
      SELECT ?1, value->>'sourceId', pos - 1, value->>'author', value->>'text', value->>'quote'
      FROM jsonb_array_elements(?3::jsonb) WITH ORDINALITY j(value, pos) WHERE ${tokenOwnsGroup}`)
      .bind(job.target_id, job.lease, JSON.stringify(result.opinions)),
    db.prepare(`DELETE FROM story_evidence WHERE story_id = ?1 AND ${tokenOwnsGroup} AND ?3 = 1`)
      .bind(job.target_id, job.lease, reviseFacts ? 1 : 0),
    db.prepare(`WITH evidence_offset AS (SELECT COALESCE(MAX(ordinal) + 1, 0) AS next FROM story_evidence WHERE story_id = ?1)
      INSERT INTO story_evidence (story_id, ordinal, article_id, fingerprint, span_start, span_end)
      SELECT ?1, evidence_offset.next + pos - 1, value->>'sourceId', value->>'fingerprint',
        (value->>'start')::integer, (value->>'end')::integer
      FROM evidence_offset CROSS JOIN jsonb_array_elements(?3::jsonb) WITH ORDINALITY j(value, pos) WHERE ${tokenOwnsGroup}`)
      .bind(job.target_id, job.lease, JSON.stringify(evidence)),
    db.prepare(`INSERT INTO editorial_prior_evidence (article_id, fingerprint, excerpt, expires_ms)
      SELECT value->>'id', value->>'fingerprint', value->>'excerpt', (value->>'expiresMs')::bigint
      FROM jsonb_array_elements(?3::jsonb) j(value) WHERE ${tokenOwnsGroup}
      ON CONFLICT (article_id) DO UPDATE SET fingerprint = excluded.fingerprint, excerpt = excluded.excerpt,
        expires_ms = excluded.expires_ms`)
      .bind(job.target_id, job.lease, pendingSnapshot),
    db.prepare(`UPDATE editorial_catalog SET revision = revision + 1 WHERE id = 1 AND ${tokenOwnsGroup}`)
      .bind(job.target_id, job.lease),
    db.prepare(`UPDATE editorial_groups SET revision = revision + 1 WHERE id = ?1 AND ${tokenOwnsGroup}
      AND EXISTS (SELECT 1 FROM editorial_items e JOIN articles a ON a.id = e.article_id AND a.fingerprint = e.fingerprint
        JOIN article_text t ON t.article_id = a.id LEFT JOIN story_sources s ON s.article_id = a.id
        WHERE e.story_id = ?1 AND a.expires_ms > ?3 AND (s.reviewed_fingerprint IS NULL OR s.reviewed_fingerprint <> e.fingerprint))`)
      .bind(job.target_id, job.lease, publishedAt),
    db.prepare(`UPDATE jobs SET due_ms = LEAST(due_ms, ?3) WHERE ${tokenOwnsGroup} AND ?4 = 1
      AND id IN (SELECT j.id FROM jobs j JOIN articles a ON a.id = j.target_id AND a.fingerprint = j.fingerprint
        WHERE j.kind = 'screen' AND j.error = ?5 AND j.done_ms IS NULL AND j.lease IS NULL AND a.expires_ms > ?3
        ORDER BY j.due_ms LIMIT 20)`).bind(job.target_id, job.lease, publishedAt + 1_000, reviseFacts ? 1 : 0, waitingOpinion),
    db.prepare(`INSERT INTO story_search (story_id, content)
      SELECT story_id, content FROM story_search_documents WHERE story_id = ?1 AND ${tokenOwnsGroup}
      ON CONFLICT (story_id) DO UPDATE SET content = excluded.content`)
      .bind(job.target_id, job.lease),
    db.prepare(`INSERT INTO jobs (id, kind, target_id, fingerprint, due_ms)
      SELECT 'brief:' || g.id || ':' || g.revision, 'brief', g.id, CAST(g.revision AS TEXT), ?3 FROM editorial_groups g
        WHERE g.id = ?1 AND g.publish_token = ?2 AND g.revision > g.published_revision
      ON CONFLICT DO NOTHING`).bind(job.target_id, job.lease, publishedAt),
  ]);
  if (!published.meta.changes) {
    const current = await db.prepare('SELECT revision FROM editorial_groups WHERE id = ?1')
      .bind(job.target_id).first<{ revision: number }>();
    if (current?.revision === group.revision) throw new RetryJob(1, 'Source changed before publication');
  } else {
    const nextBrief = publicationWrites.at(-1);
    if (nextBrief?.meta.changes) await notify(env.EDITORIAL_QUEUE, 'brief', job.target_id, String(group.revision + 1));
  }
}

async function edit(env: EditorialEnvironment, job: Job, fetcher: typeof fetch) {
  if (!env.GEMINI_API_KEY) throw new RetryJob(300, 'Gemini setup pending');
  const options = { apiKey: env.GEMINI_API_KEY, db: env.DB, fetcher };
  if (job.kind === 'screen') await screen(env, job, options);
  else await publish(env, job, options);
}

export function createEditorial(fetcher: typeof fetch = fetch) {
  return { async queue(batch: QueueBatch, env: EditorialEnvironment) {
    await consumeJobs(env.DB, batch, EDITORIAL_KINDS, (job) => edit(env, job, fetcher));
  } };
}

export default createEditorial();
