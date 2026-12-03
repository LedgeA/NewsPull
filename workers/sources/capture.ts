import { sourceTextExpiryMs } from '../../src/shared/manila.ts';
import type { CollectionWindow } from '../../src/shared/manila.ts';
import { fingerprint } from '../cloudflare-blog.ts';
import type { Job } from '../jobs.ts';
import type { Database } from '../platform.ts';
import { identityFromUrl } from '../research/store.ts';
import type { NewsCandidate, NewsSource, NewsText } from './policy.ts';

export async function captureRow(workId: string, source: NewsSource, item: NewsCandidate, article: NewsText, capturedMs: number) {
  const url = article.url ?? item.url;
  const [id, digest] = await Promise.all([fingerprint(url), fingerprint(article.body)]);
  const publishedMs = article.publishedMs ?? item.publishedMs;
  const range = publishedMs === null ? article.publishedRange : undefined;
  return {
    work_id: workId, id, url, title: item.title, published_ms: publishedMs ?? range!.startMs,
    expires_ms: sourceTextExpiryMs(capturedMs), captured_ms: capturedMs, fingerprint: digest,
    source_id: source.id, source_name: source.name, author: article.author ?? item.author ?? null,
    source_kind: source.kind, individual: Number(Boolean(source.individual)), published_day: range?.day,
    publication_earliest_ms: range?.startMs, publication_latest_ms: range?.endMs, body: article.body,
    refs: [...new Set((article.researchReferences ?? []).slice(0, 15).map(identityFromUrl).filter(Boolean))],
  };
}

export type Capture = Awaited<ReturnType<typeof captureRow>>;

const observations = `work_id text, id text, fingerprint text, expires_ms bigint, captured_ms bigint,
  title text, author text`;
const inOriginalWindow = `coalesce(articles.publication_earliest_ms, articles.published_ms) >= ?6
  AND coalesce(articles.publication_latest_ms, articles.published_ms) <= ?7`;
const pending = `JOIN refresh_work w ON w.id=r.work_id AND w.outcome IS NULL
  WHERE r.expires_ms > ?4 AND NOT EXISTS (SELECT 1 FROM sources WHERE id=w.source_id AND enabled=0)
    AND EXISTS (SELECT 1 FROM jobs WHERE id=?2 AND lease=?3 AND lease_until_ms>?4 FOR UPDATE)`;

// Store each batch transactionally. Only a new body version can write raw text or restart
// screening. The upsert locks even a conflicting unchanged row until the bookkeeping below finishes.
export function writeCaptures(db: Database, job: Job, window: CollectionWindow, rows: Capture[], now: number) {
  const args = [job.id, job.lease, now, window.edition, window.startMs, window.cutoffMs] as const;
  const save = db.prepare(`WITH input AS (
    SELECT r.* FROM jsonb_to_recordset(?1::jsonb) AS r(${observations}, url text, published_ms bigint,
      source_id text, source_name text, source_kind text, individual integer, published_day text,
      publication_earliest_ms bigint, publication_latest_ms bigint, body text, refs jsonb) ${pending}
  ), changed AS (
    INSERT INTO articles(id,url,title,published_ms,edition,expires_ms,captured_ms,fingerprint,source_id,source_name,
      author,source_kind,individual,published_day,publication_earliest_ms,publication_latest_ms)
    SELECT id,url,title,published_ms,?5,expires_ms,captured_ms,fingerprint,source_id,source_name,
      author,source_kind,individual,published_day,publication_earliest_ms,publication_latest_ms FROM input ORDER BY id
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, author=excluded.author, captured_ms=excluded.captured_ms,
      fingerprint=excluded.fingerprint, expires_ms=excluded.expires_ms
    WHERE articles.fingerprint IS DISTINCT FROM excluded.fingerprint
      AND (articles.captured_ms IS NULL OR articles.captured_ms <= excluded.captured_ms) AND ${inOriginalWindow}
    RETURNING id, fingerprint
  ), bodies AS (
    INSERT INTO article_text(article_id,body) SELECT id, body FROM changed JOIN input USING (id,fingerprint)
    ON CONFLICT(article_id) DO UPDATE SET body=excluded.body
  ), refs AS (
    INSERT INTO article_research_refs(article_id,fingerprint,identifier)
    SELECT id, fingerprint, jsonb_array_elements_text(refs) FROM changed JOIN input USING(id,fingerprint)
    ON CONFLICT DO NOTHING
  )
  INSERT INTO jobs(id,kind,target_id,fingerprint,due_ms)
    SELECT 'screen:'||id||':'||fingerprint,'screen',id,fingerprint,?4 FROM changed
    ON CONFLICT(id) DO UPDATE SET due_ms=excluded.due_ms,attempts=0,lease=NULL,lease_until_ms=NULL,done_ms=NULL,error=NULL
    RETURNING id`).bind(JSON.stringify(rows), ...args);
  // A delayed identical retrieval can shorten a deadline. A later one only advances
  // the observation timestamp, preventing an older, different response from replacing it.
  const metadata = JSON.stringify(rows.map(({ work_id, id, fingerprint, expires_ms, captured_ms, title, author }) =>
    ({ work_id, id, fingerprint, expires_ms, captured_ms, title, author })));
  const seen = db.prepare(`WITH observed AS (UPDATE articles SET
    title=CASE WHEN r.captured_ms >= articles.captured_ms THEN r.title ELSE articles.title END,
    author=CASE WHEN r.captured_ms >= articles.captured_ms THEN r.author ELSE articles.author END,
    captured_ms=greatest(articles.captured_ms,r.captured_ms), expires_ms=least(articles.expires_ms,r.expires_ms)
    FROM jsonb_to_recordset(?1::jsonb) AS r(${observations}) ${pending}
      AND articles.id=r.id AND articles.fingerprint=r.fingerprint AND ${inOriginalWindow}
      AND (articles.captured_ms < r.captured_ms OR articles.expires_ms > r.expires_ms)
    RETURNING articles.id,articles.fingerprint,articles.expires_ms)
    UPDATE editorial_prior_evidence e SET expires_ms=o.expires_ms FROM observed o
      WHERE e.article_id=o.id AND e.fingerprint=o.fingerprint AND e.expires_ms>o.expires_ms`).bind(metadata, ...args);
  const finish = db.prepare(`UPDATE refresh_work w SET payload=NULL,
    outcome=CASE WHEN a.fingerprint=r.fingerprint AND a.expires_ms>?4 AND
      NOT EXISTS (SELECT 1 FROM sources WHERE id=w.source_id AND enabled=0) AND
      coalesce(a.publication_earliest_ms,a.published_ms)>=?6 AND coalesce(a.publication_latest_ms,a.published_ms)<=?7
      THEN 'captured' ELSE 'skipped' END
    FROM jsonb_to_recordset(?1::jsonb) r(work_id text,id text,fingerprint text) LEFT JOIN articles a ON a.id=r.id
    WHERE w.id=r.work_id AND w.outcome IS NULL
      AND EXISTS (SELECT 1 FROM jobs WHERE id=?2 AND lease=?3 AND lease_until_ms>?4 FOR UPDATE)`).bind(metadata, ...args);
  return [save, seen, finish];
}
