import collector, { type CollectorEnvironment } from '../collector.ts';
import type { QueueBatch } from '../platform.ts';
import { withDatabase, type Hosted } from '../postgres.ts';

export default {
  scheduled(event: { cron: string; scheduledTime: number }, env: Hosted<CollectorEnvironment>) {
    return withDatabase(env, (connected: CollectorEnvironment) => collector.scheduled(event, connected));
  },
  queue(batch: QueueBatch, env: Hosted<CollectorEnvironment>) {
    return withDatabase(env, (connected: CollectorEnvironment) => collector.queue(batch, connected));
  },
};
