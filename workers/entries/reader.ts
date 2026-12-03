import reader, { type ReaderEnvironment } from '../reader.ts';
import { withDatabase, type Hosted } from '../postgres.ts';

export default {
  fetch(request: Request, env: Hosted<ReaderEnvironment>) {
    return withDatabase(env, (connected: ReaderEnvironment) => reader.fetch(request, connected));
  },
};
