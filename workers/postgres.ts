import postgres from 'postgres';
import type { Database, SqlResult } from './platform.ts';
import { databaseFromBatch } from './postgres-statements.ts';

export type Hosted<Env extends { DB: Database }> = Omit<Env, 'DB'> & {
  HYPERDRIVE?: { connectionString: string };
  SUPABASE_DATABASE_URL?: string;
};

export async function withDatabase<Env extends { DB: Database }, Result>(
  env: Hosted<Env>, handle: (env: Env) => Promise<Result>,
): Promise<Result> {
  const connection = env.HYPERDRIVE ? env.HYPERDRIVE.connectionString : env.SUPABASE_DATABASE_URL;
  if (!connection) throw new Error('Missing Supabase database connection');
  // Hyperdrive verifies the origin's TLS certificate. Its binding supplies the local transport settings.
  const prepare = Boolean(env.HYPERDRIVE);
  const client = postgres(connection, {
    ssl: env.HYPERDRIVE ? undefined : 'verify-full', prepare, max: 1, fetch_types: false, onnotice: false,
    types: { int8: { to: 20, from: [20], parse: Number, serialize: String } },
  });
  const DB = databaseFromBatch(async queries => {
    if (!queries.length) return [];
    return client.begin(async tx => {
      await tx`SET LOCAL search_path = pg_catalog, newspull`;
      const results: SqlResult<unknown>[] = [];
      for (const query of queries) {
        // Postgres.js overrides its client-level prepare setting for unsafe() calls.
        const rows = await tx.unsafe(query.sql, query.values, { prepare });
        results.push({ results: [...rows], meta: { changes: rows.count ?? 0, rows_read: 0, rows_written: 0 } });
      }
      return results;
    });
  });
  try {
    return await handle({ ...env, DB } as unknown as Env);
  } finally {
    await client.end();
  }
}
