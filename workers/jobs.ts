import { resolveRefreshWindow } from '../src/shared/manila.ts';
import type { RefreshTrigger } from '../src/shared/manila.ts';
import type { Database, Queue, QueueBatch, Statement } from './platform.ts';

export type JobKind = 'collect' | 'discover' | 'extract' | 'research' | 'screen' | 'brief';
export interface Job {
  id: string;
  kind: JobKind;
  target_id: string;
  fingerprint: string;
  lease: string;
  attempts: number;
}

export const COLLECT_KINDS = ['collect', 'discover', 'extract', 'research'] as const;
export const EDITORIAL_KINDS = ['screen', 'brief'] as const;
export const RECOVERY_CRON = '*/10 * * * *';

export function createJob(db: Database, kind: JobKind, target: string, dueMs: number, fingerprint = '') {
  return db.prepare(`INSERT INTO jobs (id, kind, target_id, fingerprint, due_ms) VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT (id) DO NOTHING`).bind(jobId(kind, target, fingerprint), kind, target, fingerprint, dueMs);
}

export function jobId(kind: JobKind, target: string, fingerprint = '') {
  return fingerprint ? `${kind}:${target}:${fingerprint}` : `${kind}:${target}`;
}

type RunTrigger = ({ kind: 'manual'; key: string } | Extract<RefreshTrigger, { kind: 'scheduled' }>);

export async function createRun(db: Database, queue: Queue, trigger: RunTrigger, now = Date.now()) {
  const window = resolveRefreshWindow(trigger, now);
  const id = trigger.kind === 'manual' ? `manual:${trigger.key}` : `slot:${trigger.scheduledMs}`;
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO refresh_runs (id, edition, cutoff_ms, queued_ms) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (id) DO NOTHING`).bind(id, window.edition, window.cutoffMs, now),
    createJob(db, 'collect', id, now),
  ]);
  if (inserted.meta.changes) await notify(queue, 'collect', id);
  return id;
}

export async function notify(queue: Queue, kind: JobKind, target: string, fingerprint = '') {
  try { await queue.send({ id: jobId(kind, target, fingerprint) }); }
  catch { console.warn('Durable job notification will be retried by reconciliation', { kind }); }
}

export async function notifyBatch(queue: Queue, ids: string[]) {
  if (!ids.length) return;
  try {
    if (queue.sendBatch) await queue.sendBatch(ids.map((id) => ({ body: { id } })));
    else for (const id of ids) await queue.send({ id });
  } catch { console.warn('Durable work will be notified by reconciliation'); }
}

export async function recoverJobs(db: Database, queue: Queue, kinds: readonly JobKind[]) {
  const now = Date.now();
  const { results } = await db.prepare(`SELECT id FROM jobs
    WHERE kind IN (SELECT jsonb_array_elements_text(?1::jsonb)) AND done_ms IS NULL AND due_ms <= ?2
      AND (lease_until_ms IS NULL OR lease_until_ms <= ?2)
    ORDER BY due_ms, id LIMIT 16`).bind(JSON.stringify(kinds), now).all<{ id: string }>();
  await notifyBatch(queue, results.map(({ id }) => id));
}

export class RetryJob extends Error {
  readonly delaySeconds: number;
  readonly reason: string;

  constructor(delaySeconds: number, reason: string) {
    super(reason);
    this.delaySeconds = delaySeconds;
    this.reason = reason;
  }
}

export function completeJob(db: Database, job: Job, now = Date.now()): Statement {
  return db.prepare(`UPDATE jobs SET done_ms = ?3, lease = NULL, lease_until_ms = NULL, error = NULL
    WHERE id = ?1 AND lease = ?2 AND lease_until_ms > ?3 AND done_ms IS NULL`).bind(job.id, job.lease, now);
}

export async function consumeJobs(db: Database, batch: QueueBatch, kinds: readonly JobKind[],
  perform: (job: Job) => Promise<void>, afterCompletion?: () => Promise<void>) {
  for (const message of batch.messages) {
    const id = message.body?.id;
    if (typeof id !== 'string' || id.length > 200) { message.ack(); continue; }
    const now = Date.now();
    const job = await db.prepare(`UPDATE jobs SET lease = ?2, lease_until_ms = ?3, attempts = attempts + 1
      WHERE id = ?1 AND due_ms <= ?4 AND done_ms IS NULL AND (lease_until_ms IS NULL OR lease_until_ms <= ?4)
        AND kind IN (SELECT jsonb_array_elements_text(?5::jsonb)) RETURNING id, kind, target_id, fingerprint, attempts, lease`)
      .bind(id, crypto.randomUUID(), now + 90_000, now, JSON.stringify(kinds)).first<Job>();
    if (!job) { message.ack(); continue; }
    try {
      await perform(job);
      const completed = await completeJob(db, job).run();
      if (completed.meta.changes && afterCompletion) await afterCompletion();
    } catch (error) {
      const retry = error instanceof RetryJob ? error : new RetryJob(Math.min(900, 15 * job.attempts), 'Processing failed');
      await db.prepare(`UPDATE jobs SET due_ms = ?3, lease = NULL, lease_until_ms = NULL, error = ?4
        WHERE id = ?1 AND lease = ?2 AND done_ms IS NULL`)
        .bind(id, job.lease, Date.now() + retry.delaySeconds * 1000, retry.reason).run();
    }
    message.ack();
  }
}
