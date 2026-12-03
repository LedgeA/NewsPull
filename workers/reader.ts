import { collectionWindow } from '../src/shared/manila.ts';
import { createRun } from './jobs.ts';
import { redirectToSignIn, signIn, signOut, verifyOwner } from './owner.ts';
import type { OwnerSettings } from './owner.ts';
import type { Database, Queue } from './platform.ts';
import { readResearch, RESEARCH_CHANNELS } from './research.ts';
import { addSource, setSourceEnabled, trackedSources } from './source-state.ts';
import { INITIAL_NEWS_SOURCES } from './sources/policy.ts';

export interface ReaderEnvironment extends OwnerSettings {
  DB: Database;
  COLLECTOR_QUEUE: Queue;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

interface StoryRow {
  id: string;
  headline: string;
  brief: string;
  genres_json: string;
  published_ms: number;
  source_revision: number;
  seen_revision: number;
  is_read: number;
  related_story_id: string | null;
  uncertainty_json: string;
  historical_brief: string | null;
}

interface SourceLink { story_id: string; title: string; url: string; name: string; role: 'news' | 'opinion' }
interface Opinion { story_id: string; author: string; text: string; quote: string | null; url: string }
interface Report {
  source_id: string; state: 'ok' | 'partial' | 'held'; detail: string | null;
  discovered: number; captured: number; held: number;
  last_checked_ms: number; last_ok_ms: number | null;
}
const pageSize = 30;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const readingRoute = /^\/api\/stories\/([a-f0-9]{64})\/reading$/;
const storyRoute = /^\/api\/stories\/([a-f0-9]{64})$/;
const sourceRoute = /^\/api\/sources\/([^/]{1,500})$/;

const baseHeaders = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: baseHeaders });
}

const storyQuery = `SELECT s.id, s.headline, s.brief, s.genres_json, s.published_ms,
  s.related_story_id, s.uncertainty_json, s.historical_brief, s.source_revision,
  COALESCE(r.seen_revision, 0) AS seen_revision, COALESCE(r.is_read, 0) AS is_read
  FROM stories s LEFT JOIN reading_state r ON r.story_id=s.id`;

async function storyDetails(db: Database, stories: StoryRow[]) {
  if (!stories.length) return [];
  const ids = JSON.stringify(stories.map(({ id }) => id));
  const [links, opinions] = await Promise.all([
    db.prepare(`SELECT l.story_id,a.title,a.url,a.source_name AS name,l.role
      FROM jsonb_array_elements_text(?1::jsonb) i(value) JOIN story_sources l ON l.story_id=i.value JOIN articles a ON a.id=l.article_id
      ORDER BY l.role='opinion',a.published_ms,a.id`).bind(ids).all<SourceLink>(),
    db.prepare(`SELECT o.story_id,o.author,o.text,o.quote,a.url
      FROM jsonb_array_elements_text(?1::jsonb) i(value) JOIN story_opinions o ON o.story_id=i.value JOIN articles a ON a.id=o.article_id
      ORDER BY a.published_ms,a.id,o.ordinal`).bind(ids).all<Opinion>(),
  ]);
  return stories.map((story) => {
    const sources = links.results.filter((link) => link.story_id === story.id)
      .map(({ title, url, name, role }) => ({ title, url, name, role }));
    return {
      id: story.id, title: story.headline, summary: story.brief, genres: JSON.parse(story.genres_json),
      sources, newsSourceCount: sources.filter(({ role }) => role === 'news').length,
      opinions: opinions.results.filter((item) => item.story_id === story.id)
        .map(({ author, text, quote, url }) => ({ author, text, quote, url })),
      publishedMs: story.published_ms, read: story.is_read === 1, sourceRevision: story.source_revision,
      newSource: story.source_revision > story.seen_revision, relatedStoryId: story.related_story_id,
      uncertainty: JSON.parse(story.uncertainty_json), historicalBrief: story.historical_brief,
    };
  });
}

async function feed(db: Database, url: URL, now: number) {
  const view = url.searchParams.get('view') ?? 'week';
  const query = (url.searchParams.get('q') ?? '').trim();
  const genre = (url.searchParams.get('genre') ?? '').trim().toLowerCase();
  const offset = Number(url.searchParams.get('offset') ?? '0');
  if (!['week', 'archive', 'unread'].includes(view) || query.length > 160 || genre.length > 80 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 50_000) return json({ error: 'Invalid feed filters' }, 400);
  const terms = query.normalize('NFC').match(/[\p{L}\p{N}]{1,64}/gu)?.slice(0, 12) ?? [];
  const match = terms.map((term) => term + ':*').join(' & ');
  if (query && !match) return json({ stories: [], nextOffset: null });
  const { edition } = collectionWindow(now);
  const { results } = await db.prepare(`${storyQuery}
    WHERE (?2 <> '' OR ?3 = 'unread' OR
      (?3='week' AND EXISTS (SELECT 1 FROM story_editions e WHERE e.story_id=s.id AND e.edition=?1)) OR
      (?3='archive' AND s.edition<>?1))
      AND (?3 <> 'unread' OR COALESCE(r.is_read, 0) = 0)
      AND (?5 = '' OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(s.genres_json::jsonb) g(value) WHERE lower(g.value)=?5))
      ${match ? "AND s.id IN (SELECT story_id FROM story_search WHERE document @@ to_tsquery('simple', search_fold(?2)))" : ''}
    ORDER BY s.published_ms DESC, s.id DESC LIMIT ${pageSize + 1} OFFSET ?4`)
    .bind(edition, match, view, offset, genre).all<StoryRow>();
  const genres = offset ? [] : (await db.prepare('SELECT name FROM reader_genres ORDER BY lower(name), name LIMIT 120')
    .all<{ name: string }>()).results.map(({ name }) => name);
  return json({ stories: await storyDetails(db, results.slice(0, pageSize)), genres,
    nextOffset: results.length > pageSize ? offset + pageSize : null });
}

async function reports(db: Database) {
  // A new run without a report yet should not erase the previous result for a source.
  const { results } = await db.prepare(`WITH latest AS (
    SELECT p.*,r.queued_ms,ROW_NUMBER() OVER (PARTITION BY p.source_id ORDER BY r.queued_ms DESC,r.id DESC) AS ordinal,
      MAX(CASE WHEN p.state='ok' AND NOT EXISTS (SELECT 1 FROM refresh_work x
        WHERE x.run_id=p.run_id AND x.source_id=p.source_id AND x.kind='extract' AND x.outcome='held')
        THEN r.completed_ms END) OVER (PARTITION BY p.source_id) AS last_ok_ms
    FROM source_reports p JOIN refresh_runs r ON r.id=p.run_id
    WHERE r.queued_ms >= (SELECT COALESCE(MAX(queued_ms),0) FROM refresh_runs)-1209600000)
    SELECT p.source_id,p.state,p.detail,p.discovered,SUM(CASE WHEN w.outcome='captured' THEN 1 ELSE 0 END) AS captured,
      SUM(CASE WHEN w.outcome='held' THEN 1 ELSE 0 END) AS held,
      p.queued_ms AS last_checked_ms,p.last_ok_ms
    FROM latest p LEFT JOIN refresh_work w ON w.run_id=p.run_id AND w.kind='extract' AND w.source_id=p.source_id
    WHERE p.ordinal=1 GROUP BY p.source_id,p.state,p.detail,p.discovered,p.queued_ms,p.last_ok_ms`).all<Report>();
  return results.map(({ source_id, state, detail, last_checked_ms, last_ok_ms, ...counts }) => ({
    id: source_id, state: state === 'ok' && counts.held ? 'partial' : state,
    detail: detail ?? (counts.held ? 'Some items had no verified date or accessible full text.' : null),
    lastCheckedMs: last_checked_ms, lastOkMs: last_ok_ms, ...counts,
  }));
}

const sourceNames = new Map([
  ...INITIAL_NEWS_SOURCES.map(({ id, name }) => [id, name] as const),
  ['arxiv-ai', 'arXiv AI'], ['arxiv-ml', 'arXiv Machine Learning'],
  ['arxiv-cv', 'arXiv Computer Vision'], ['openreview-iclr', 'OpenReview ICLR'],
]);

async function refreshSourceIssues(db: Database, runId: string) {
  const { results } = await db.prepare(`WITH issues AS (
    SELECT w.source_id, 'retrying' AS state, MIN(j.error) AS detail, 0 AS priority
    FROM refresh_work w JOIN jobs j ON j.id=w.kind||':'||w.id
    WHERE w.run_id=?1 AND j.done_ms IS NULL AND j.error IS NOT NULL
    GROUP BY w.source_id
    UNION ALL
    SELECT p.source_id, CASE WHEN p.state='held' THEN 'held' ELSE 'partial' END,
      COALESCE(p.detail, CASE WHEN p.state='ok' THEN 'Some items had no verified date or accessible full text.' END), 1
    FROM source_reports p
    WHERE p.run_id=?1 AND (p.state<>'ok' OR EXISTS (
      SELECT 1 FROM refresh_work w WHERE w.run_id=p.run_id AND w.source_id=p.source_id
        AND w.kind='extract' AND w.outcome='held'))
  )
  SELECT i.source_id AS id,s.name,i.state,i.detail FROM issues i
  LEFT JOIN sources s ON s.id=i.source_id
  WHERE COALESCE(s.enabled,1)=1 ORDER BY i.priority,i.source_id`).bind(runId)
    .all<{ id: string; name: string | null; state: 'retrying' | 'held' | 'partial'; detail: string | null }>();
  const seen = new Set<string>();
  return results.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }).map((issue) => ({ ...issue, name: issue.name ?? sourceNames.get(issue.id) ?? issue.id }));
}

async function status(db: Database) {
  const [latest, processing, paused] = await Promise.all([
    db.prepare(`SELECT id,edition,cutoff_ms AS "cutoffMs",started_ms AS "startedMs",completed_ms AS "completedMs",error
      FROM refresh_runs ORDER BY queued_ms DESC LIMIT 1`).first<{ id: string }>(),
    db.prepare(`SELECT (EXISTS (SELECT 1 FROM jobs WHERE done_ms IS NULL))::integer AS pending,
      (SELECT COALESCE(MAX(published_ms),0) FROM stories) AS "publicationMs",
      (SELECT error FROM jobs WHERE done_ms IS NULL AND error IS NOT NULL AND kind IN ('collect','screen','brief')
        ORDER BY due_ms LIMIT 1) AS error`).first(),
    db.prepare('SELECT model,resume_ms AS "resumeMs" FROM model_backoff WHERE resume_ms>?1 ORDER BY resume_ms')
      .bind(Date.now()).all<{ model: string; resumeMs: number }>(),
  ]);
  const sourceIssues = latest ? await refreshSourceIssues(db, latest.id) : [];
  return json({ latest, processing, sourceIssues, pausedModels: paused.results, currentEdition: collectionWindow(Date.now()).edition });
}

async function sourceList(db: Database) {
  const [catalog, outcomes] = await Promise.all([trackedSources(db), reports(db)]);
  return json({ sources: catalog.map((source) => ({
    ...source, report: outcomes.find((report) => report.id === source.id) ?? null,
  })) });
}

async function research(db: Database, url: URL) {
  const query = (url.searchParams.get('q') ?? '').trim();
  if (query.length > 160) return json({ error: 'Invalid Research search' }, 400);
  const { edition } = collectionWindow(Date.now());
  const [papers, outcomes] = await Promise.all([readResearch(db, edition, query), reports(db)]);
  return json({ papers, edition, sources: outcomes.filter(({ id }) => RESEARCH_CHANNELS.some((channel) => channel === id)) });
}

async function requestObject(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json' || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > 2048) { await reader.cancel(); return null; }
      text += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch { return null; }
  finally { reader.releaseLock(); }
}

async function changeReading(db: Database, id: string, request: Request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    return json({ error: 'Expected JSON' }, 415);
  }
  const value = await requestObject(request);
  if (!value) return json({ error: 'Invalid reading state' }, 400);
  const read = typeof value.read === 'boolean' ? Number(value.read) : null;
  const seen = typeof value.seenRevision === 'number' && Number.isSafeInteger(value.seenRevision) && value.seenRevision >= 0
    ? value.seenRevision : null;
  if ((read === null) === (seen === null)) return json({ error: 'Choose one reading action' }, 400);

  const result = await db.prepare(`INSERT INTO reading_state (story_id, is_read, seen_revision)
    SELECT id, COALESCE(?2::integer, 0), LEAST(COALESCE(?3::bigint, 0), source_revision) FROM stories WHERE id = ?1
    ON CONFLICT (story_id) DO UPDATE SET is_read = COALESCE(?2::integer, reading_state.is_read),
      seen_revision = GREATEST(reading_state.seen_revision, excluded.seen_revision)
    RETURNING is_read, seen_revision`).bind(id, read, seen).first();
  return result ? json(result) : json({ error: 'Story unavailable' }, 404);
}

export default { async fetch(request: Request, env: ReaderEnvironment) {
    const url = new URL(request.url);
    if (url.pathname === '/sign-in') return signIn(request, env);
    if (request.method === 'POST' && url.pathname === '/sign-out') {
      if (request.headers.get('origin') !== url.origin) return json({ error: 'Origin denied' }, 403);
      return signOut(request, env);
    }
    if (!await verifyOwner(request, env)) {
      return request.method === 'GET' && !url.pathname.startsWith('/api/') ? redirectToSignIn() : json({ error: 'Owner sign-in required' }, 401);
    }
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    if (!isRead && request.headers.get('origin') !== url.origin) return json({ error: 'Origin denied' }, 403);
    if (request.method === 'GET' && url.pathname === '/api/feed') return feed(env.DB, url, Date.now());
    if (request.method === 'GET' && url.pathname === '/api/status') return status(env.DB);
    if (request.method === 'GET' && url.pathname === '/api/research') return research(env.DB, url);
    if (request.method === 'GET' && url.pathname === '/api/sources') return sourceList(env.DB);
    if (request.method === 'POST' && url.pathname === '/api/sources') {
      const body = await requestObject(request);
      if (!body) return json({ error: 'Expected source details as JSON' }, 400);
      const result = await addSource(env.DB, body);
      return 'error' in result ? json({ error: result.error }, result.status) : json(result, 201);
    }
    const source = sourceRoute.exec(url.pathname);
    if (request.method === 'PUT' && source) {
      const body = await requestObject(request);
      let id: string;
      try { id = decodeURIComponent(source[1]); } catch { return json({ error: 'Invalid source' }, 400); }
      if (typeof body?.enabled !== 'boolean') return json({ error: 'Expected enabled as true or false' }, 400);
      const result = await setSourceEnabled(env.DB, id, body.enabled);
      if (!result) return json({ error: 'Source unavailable' }, 404);
      return 'error' in result ? json({ error: result.error }, result.status) : json(result);
    }
    const story = storyRoute.exec(url.pathname);
    if (request.method === 'GET' && story) {
      const row = await env.DB.prepare(`${storyQuery} WHERE s.id=?1`).bind(story[1]).first<StoryRow>();
      return row ? json((await storyDetails(env.DB, [row]))[0]) : json({ error: 'Story unavailable' }, 404);
    }
    if (request.method === 'POST' && url.pathname === '/api/refresh') {
      const key = request.headers.get('idempotency-key') ?? '';
      if (!uuid.test(key)) return json({ error: 'Expected an idempotency key' }, 400);
      return json({ id: await createRun(env.DB, env.COLLECTOR_QUEUE, { kind: 'manual', key }) }, 202);
    }
    const reading = readingRoute.exec(url.pathname);
    if (request.method === 'PUT' && reading) return changeReading(env.DB, reading[1], request);
    if (!isRead || url.pathname.startsWith('/api/')) return json({ error: 'Route unavailable' }, 404);
    const asset = await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    for (const [name, value] of Object.entries(baseHeaders)) headers.set(name, value);
    headers.set('content-security-policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    return new Response(asset.body, { status: asset.status, headers });
} };
