import { collectionWindow, isInWindow, MANILA_REFRESH_CRONS } from '../src/shared/manila.ts';
import type { CollectionWindow } from '../src/shared/manila.ts';
import { fingerprint, SourceError } from './cloudflare-blog.ts';
import {
  COLLECT_KINDS, EDITORIAL_KINDS, RECOVERY_CRON, RetryJob, consumeJobs, createRun, jobId, notifyBatch, recoverJobs,
} from './jobs.ts';
import type { Job } from './jobs.ts';
import type { Database, Queue, QueueBatch, Statement } from './platform.ts';
import { RESEARCH_CHANNELS, refreshResearch } from './research.ts';
import { captureRow, writeCaptures } from './sources/capture.ts';
import type { Capture } from './sources/capture.ts';
import { discoverNews, readNews } from './sources.ts';
import type { NewsCandidate, NewsPublicationRange, NewsSource } from './sources.ts';
import { PublisherChallenge } from './sources/network.ts';
import { trackedSources } from './source-state.ts';

export interface CollectorEnvironment {
  DB: Database;
  COLLECTOR_QUEUE: Queue;
  EDITORIAL_QUEUE: Queue;
}

interface CollectionServices {
  sources: typeof trackedSources;
  discover: typeof discoverNews;
  read: typeof readNews;
  research: typeof refreshResearch;
  researchChannels: readonly string[];
}

interface Work {
  id: string;
  kind: 'discover' | 'extract' | 'research';
  sourceId: string;
  payload: string | null;
  outcome?: 'held' | 'skipped';
}

interface StoredWork {
  id: string;
  run_id: string;
  source_id: string;
  payload: string | null;
  captured_ms: number | null;
  cutoff_ms: number;
  outcome: string | null;
}

type SourceState = 'ok' | 'partial' | 'held';

function report(db: Database, job: Job, run: string, source: string, state: SourceState, detail?: string, count?: number) {
  return db.prepare(`INSERT INTO source_reports (run_id, source_id, state, detail, discovered)
    SELECT ?1,?2,?3,?4,COALESCE(?5,0)
    WHERE EXISTS(SELECT 1 FROM jobs WHERE id=?6 AND lease=?7 AND lease_until_ms>?8 FOR UPDATE)
    ON CONFLICT(run_id, source_id) DO UPDATE SET
    state=excluded.state, detail=excluded.detail, discovered=COALESCE(?5, source_reports.discovered)`)
    .bind(run, source, state, detail?.slice(0, 280) || null, count ?? null, job.id, job.lease, Date.now());
}

function inWindow(ms: number | null, range: NewsPublicationRange | undefined, window: CollectionWindow) {
  return ms !== null ? isInWindow(ms, window) : Boolean(range && range.startMs <= range.endMs
    && isInWindow(range.startMs, window) && isInWindow(range.endMs, window));
}

function payloadBatches<T>(entries: T[]): T[][] {
  const groups: T[][] = [];
  let rows: T[] = [];
  let size = 2;
  const encoder = new TextEncoder();
  for (const work of entries) {
    const row = JSON.stringify(work);
    const bytes = encoder.encode(row).byteLength + 1;
    if (bytes > 900_000) throw new RetryJob(300, 'An article exceeds the source storage limit');
    if (rows.length && size + bytes > 900_000) {
      groups.push(rows);
      rows = [];
      size = 2;
    }
    rows.push(work);
    size += bytes;
  }
  if (rows.length) groups.push(rows);
  return groups;
}

function insertWork(db: Database, run: string, work: Work[], job: Job, now: number): Statement[] {
  const statements: Statement[] = [];
  for (const payload of payloadBatches(work)) {
    statements.push(db.prepare(`INSERT INTO refresh_work (id, run_id, source_id, kind, payload, outcome)
      SELECT r.id, ?2, r."sourceId", r.kind, r.payload, r.outcome
      FROM jsonb_to_recordset(?1::jsonb) r(id text,"sourceId" text,kind text,payload text,outcome text)
      WHERE EXISTS (SELECT 1 FROM jobs WHERE id=?3 AND lease=?4 AND lease_until_ms>?5 FOR UPDATE)
      ON CONFLICT(id) DO NOTHING`).bind(JSON.stringify(payload), run, job.id, job.lease, now));
  }
  const queued = work.filter(({ kind, payload }) => kind !== 'extract' || payload !== null);
  if (queued.length) statements.push(db.prepare(`INSERT INTO jobs(id,kind,target_id,due_ms)
    SELECT w.kind||':'||w.id,w.kind,w.id,?4 FROM refresh_work w
      JOIN jsonb_array_elements_text(?1::jsonb) ids(value) ON ids.value=w.id
    WHERE w.outcome IS NULL AND EXISTS (SELECT 1 FROM jobs WHERE id=?2 AND lease=?3 AND lease_until_ms>?4 FOR UPDATE)
    ON CONFLICT(id) DO NOTHING`).bind(JSON.stringify(queued.map(({ id }) => id)), job.id, job.lease, now));
  return statements;
}

async function collect(env: CollectorEnvironment, job: Job, services: CollectionServices) {
  const now = Date.now();
  const run = await env.DB.prepare(`UPDATE refresh_runs SET
    cutoff_ms=CASE WHEN started_ms IS NULL AND id LIKE 'manual:%' THEN ?2 ELSE cutoff_ms END,
    edition=CASE WHEN started_ms IS NULL AND id LIKE 'manual:%' THEN ?3 ELSE edition END,
    started_ms=COALESCE(started_ms,?2)
    WHERE id=?1 AND completed_ms IS NULL RETURNING id`).bind(job.target_id, now, collectionWindow(now).edition).first<{ id: string }>();
  if (!run) return;
  const sources = (await services.sources(env.DB)).filter(({ enabled }) => enabled);
  const work: Work[] = [
    ...sources.map((source): Work => ({ id: `${run.id}/news/${source.id}`, kind: 'discover',
      sourceId: source.id, payload: JSON.stringify(source) })),
    ...services.researchChannels.map((channel): Work => ({ id: `${run.id}/research/${channel}`, kind: 'research',
      sourceId: channel, payload: null })),
  ];
  await Promise.all(work.map(async (item) => { item.id = await fingerprint(item.id); }));
  const statements = insertWork(env.DB, run.id, work, job, Date.now());
  if (statements.length) await env.DB.batch(statements);
  await notifyBatch(env.COLLECTOR_QUEUE, work.map(({ kind, id }) => jobId(kind, id)));
}

async function discover(env: CollectorEnvironment, job: Job, work: StoredWork, window: CollectionWindow, services: CollectionServices) {
  if (!work.payload) return;
  const source = JSON.parse(work.payload) as NewsSource;
  const record = await env.DB.prepare('SELECT enabled FROM sources WHERE id=?1').bind(source.id).first<{ enabled: number }>();
  if (record?.enabled === 0) {
    await report(env.DB, job, work.run_id, source.id, 'held', 'Source paused').run();
    return;
  }
  const retrievedMs = Date.now();
  const discovered = await services.discover(source, window);
  const accepted = new Map(discovered.entries.filter((item) => item.publishedMs === null || isInWindow(item.publishedMs, window))
    .map((item) => [item.url, item]));
  const entries = [...accepted.values()];
  const selected = entries.slice(0, 100);
  const queued: Work[] = [];
  const captures: Capture[] = [];
  const candidates = await Promise.all(selected.map(async (item): Promise<Work> => {
    const id = await fingerprint(`${work.id}\n${item.url}`);
    const candidate: Work = { id, sourceId: source.id, kind: 'extract', payload: null };
    if (!item.body) {
      candidate.payload = JSON.stringify({ source, item });
      queued.push(candidate);
      return candidate;
    }
    // Inline feeds already retrieved the full text. Verify it with the same adapter
    // as page extractions and persist its only raw copy at the original capture time.
    const article = await services.read(source, item);
    if (article?.body && inWindow(article.publishedMs ?? item.publishedMs, article.publishedRange, window)) {
      captures.push(await captureRow(id, source, item, article, retrievedMs));
    } else candidate.outcome = 'held';
    return candidate;
  }));
  const clipped = entries.length > candidates.length;
  const completed = Date.now();
  const statements = insertWork(env.DB, work.run_id, candidates, job, completed);
  const captureIndexes: number[] = [];
  for (const group of payloadBatches(captures)) {
    captureIndexes.push(statements.length);
    statements.push(...writeCaptures(env.DB, job, window, group, completed));
  }
  statements.push(report(env.DB, job, work.run_id, source.id, clipped ? 'partial' : discovered.state ?? 'ok',
    clipped ? 'The source has more articles than one discovery job can collect.' : discovered.detail, candidates.length));
  const results = await env.DB.batch<{ id: string }>(statements);
  await notifyBatch(env.EDITORIAL_QUEUE, captureIndexes.flatMap((index) => results[index].results.map(({ id }) => id)));
  await notifyBatch(env.COLLECTOR_QUEUE, queued.map(({ id }) => jobId('extract', id)));
}

function finishExtract(db: Database, job: Job, id: string, outcome: 'held' | 'skipped') {
  return db.prepare(`UPDATE refresh_work SET outcome=?2,payload=NULL WHERE id=?1 AND outcome IS NULL
    AND EXISTS (SELECT 1 FROM jobs WHERE id=?3 AND lease=?4 AND lease_until_ms>?5 FOR UPDATE)`)
    .bind(id, outcome, job.id, job.lease, Date.now());
}

async function extract(env: CollectorEnvironment, job: Job, work: StoredWork, window: CollectionWindow, services: CollectionServices) {
  if (work.outcome) return;
  if (!work.payload) { await finishExtract(env.DB, job, work.id, 'skipped').run(); return; }
  const { source, item } = JSON.parse(work.payload) as { source: NewsSource; item: NewsCandidate };
  const record = await env.DB.prepare('SELECT enabled FROM sources WHERE id=?1').bind(source.id).first<{ enabled: number }>();
  if (record?.enabled === 0) { await finishExtract(env.DB, job, work.id, 'skipped').run(); return; }
  const outside = await env.DB.prepare(`SELECT id FROM articles WHERE url=?1 AND
    (coalesce(publication_earliest_ms,published_ms)<?2 OR coalesce(publication_latest_ms,published_ms)>?3)`)
    .bind(item.url, window.startMs, window.cutoffMs).first();
  if (outside) { await finishExtract(env.DB, job, work.id, 'skipped').run(); return; }
  const started = Date.now();
  const article = await services.read(source, item);
  const published = article?.publishedMs ?? item.publishedMs;
  const range = published === null ? article?.publishedRange : undefined;
  if (!article?.body || !inWindow(published, range, window)) {
    const uncertain = published === null && (!range || (range.endMs >= window.startMs && range.startMs <= window.cutoffMs));
    await finishExtract(env.DB, job, work.id, !article?.body || uncertain ? 'held' : 'skipped').run();
    return;
  }
  const captured = await captureRow(work.id, source, item, article, work.captured_ms ?? started);
  const [queued] = await env.DB.batch<{ id: string }>(writeCaptures(env.DB, job, window, [captured], Date.now()));
  await notifyBatch(env.EDITORIAL_QUEUE, queued.results.map(({ id }) => id));
}

async function processWork(env: CollectorEnvironment, job: Job, services: CollectionServices) {
  if (job.kind === 'collect') return collect(env, job, services);
  const work = await env.DB.prepare(`SELECT w.id,w.run_id,w.source_id,
    CASE WHEN w.payload_expires_ms<=?2 THEN NULL ELSE w.payload END AS payload,w.captured_ms,w.outcome,r.cutoff_ms
    FROM refresh_work w JOIN refresh_runs r ON r.id=w.run_id WHERE w.id=?1`).bind(job.target_id, Date.now()).first<StoredWork>();
  if (!work) return;
  const window = collectionWindow(work.cutoff_ms);
  try {
    if (job.kind === 'discover') await discover(env, job, work, window, services);
    if (job.kind === 'extract') await extract(env, job, work, window, services);
    if (job.kind === 'research') {
      const result = await services.research(env.DB, work.source_id, window);
      await report(env.DB, job, work.run_id, work.source_id, result.state, result.detail).run();
    }
  } catch (error) {
    const reason = error instanceof RetryJob ? error.reason : error instanceof SourceError ? error.message : 'Source could not be read';
    if (!(error instanceof PublisherChallenge) && job.attempts < 3) throw new RetryJob(90, reason);
    await report(env.DB, job, work.run_id, work.source_id, job.kind === 'extract' ? 'partial' : 'held', reason).run();
    if (job.kind === 'extract') await finishExtract(env.DB, job, work.id, 'held').run();
  }
}

async function completeAvailableRuns(db: Database) {
  const now = Date.now();
  await db.prepare(`UPDATE refresh_runs SET completed_ms=?1 WHERE completed_ms IS NULL AND id IN (
    SELECT r.id FROM refresh_runs r WHERE r.started_ms IS NOT NULL AND r.completed_ms IS NULL
      AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id='collect:'||r.id AND j.done_ms IS NULL)
      AND NOT EXISTS(SELECT 1 FROM refresh_work w JOIN jobs j ON j.id=w.kind||':'||w.id
        WHERE w.run_id=r.id AND j.done_ms IS NULL)
    ORDER BY r.queued_ms LIMIT 24)`).bind(now).run();
}

async function reconcileSchedule(env: CollectorEnvironment, now: number) {
  const day = 86_400_000;
  const midnightUtc = Math.floor(now / day) * day;
  const candidates: number[] = [];
  for (let offset = 7; offset >= 0; offset--) {
    const start = midnightUtc - offset * day;
    candidates.push(start + 16 * 3_600_000);
    if (new Date(start).getUTCDay() === 6) candidates.push(start + 16 * 3_600_000 - 60_000);
  }
  const { results: missed } = await env.DB.prepare(`SELECT value::bigint AS slot FROM jsonb_array_elements_text(?1::jsonb) slots(value)
    WHERE value::bigint BETWEEN (SELECT MIN(queued_ms) FROM refresh_runs) AND ?2
      AND NOT EXISTS(SELECT 1 FROM refresh_runs WHERE id='slot:'||slots.value)
    ORDER BY slot DESC LIMIT 2`).bind(JSON.stringify(candidates), now).all<{ slot: number }>();
  for (const { slot } of missed) {
    await createRun(env.DB, env.COLLECTOR_QUEUE, { kind: 'scheduled', scheduledMs: slot }, now);
  }
}

async function recover(env: CollectorEnvironment) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM article_text WHERE article_id IN (SELECT a.id FROM articles a JOIN article_text t ON a.id=t.article_id
      WHERE a.expires_ms<=?1 ORDER BY a.expires_ms LIMIT 80 FOR UPDATE OF a,t SKIP LOCKED)`).bind(now),
    env.DB.prepare(`DELETE FROM editorial_prior_evidence WHERE article_id IN (SELECT article_id FROM editorial_prior_evidence
      WHERE expires_ms<=?1 ORDER BY expires_ms LIMIT 80 FOR UPDATE SKIP LOCKED)`).bind(now),
    env.DB.prepare(`UPDATE refresh_work SET payload=NULL,outcome='held' WHERE id IN (SELECT id FROM refresh_work
      WHERE payload_expires_ms<=?1 AND payload IS NOT NULL ORDER BY payload_expires_ms LIMIT 80 FOR UPDATE SKIP LOCKED)`).bind(now),
  ]);
  await env.DB.prepare(`WITH stalled AS (
    SELECT j.id,w.id AS work_id,w.run_id,w.source_id,j.kind FROM jobs j JOIN refresh_work w ON w.id=j.target_id
    WHERE j.kind=w.kind AND j.done_ms IS NULL AND j.attempts>=4 AND j.due_ms<=?1 AND COALESCE(j.lease_until_ms,0)<=?1
    ORDER BY j.due_ms,j.id LIMIT 6 FOR UPDATE OF j SKIP LOCKED
  ), stopped AS (
    UPDATE jobs j SET done_ms=?1,lease=NULL,lease_until_ms=NULL,error='Source run stopped after repeated worker failures'
    FROM stalled s WHERE j.id=s.id
  ), discarded AS (
    UPDATE refresh_work w SET outcome='held',payload=NULL FROM stalled s
    WHERE w.id=s.work_id AND s.kind='extract' AND w.outcome IS NULL
  )
  INSERT INTO source_reports(run_id,source_id,state,detail)
    SELECT run_id,source_id,CASE WHEN bool_and(kind='extract') THEN 'partial' ELSE 'held' END,'Repeated Worker failures'
    FROM stalled GROUP BY run_id,source_id
    ON CONFLICT(run_id,source_id) DO UPDATE SET state=excluded.state,detail=excluded.detail`).bind(now).run();
  await reconcileSchedule(env, now);
  await completeAvailableRuns(env.DB);
  await Promise.all([recoverJobs(env.DB, env.COLLECTOR_QUEUE, COLLECT_KINDS), recoverJobs(env.DB, env.EDITORIAL_QUEUE, EDITORIAL_KINDS)]);
}

export function createCollector(overrides: Partial<CollectionServices> = {}) {
  const services: CollectionServices = { sources: trackedSources, discover: discoverNews, read: readNews,
    research: refreshResearch, researchChannels: RESEARCH_CHANNELS, ...overrides };
  return {
    async scheduled(event: { cron: string; scheduledTime: number }, env: CollectorEnvironment) {
      if (MANILA_REFRESH_CRONS.some((cron) => cron === event.cron)) {
        await createRun(env.DB, env.COLLECTOR_QUEUE, { kind: 'scheduled', scheduledMs: event.scheduledTime });
      }
      if (event.cron === RECOVERY_CRON) await recover(env);
    },
    async queue(batch: QueueBatch, env: CollectorEnvironment) {
      await consumeJobs(env.DB, batch, COLLECT_KINDS, (job) => processWork(env, job, services), () => completeAvailableRuns(env.DB));
    },
  };
}

export default createCollector();
