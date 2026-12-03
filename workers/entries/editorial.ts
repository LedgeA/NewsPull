import editorial, { type EditorialEnvironment } from '../editorial.ts';
import type { QueueBatch } from '../platform.ts';
import { withDatabase, type Hosted } from '../postgres.ts';

export default {
  queue(batch: QueueBatch, env: Hosted<EditorialEnvironment>) {
    return withDatabase(env, (connected: EditorialEnvironment) => editorial.queue(batch, connected));
  },
};
