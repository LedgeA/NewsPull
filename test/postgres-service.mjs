import { parentPort } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const schema = await readFile(new URL('../supabase/migrations/20261203000000_newspull.sql', import.meta.url), 'utf8');
const pg = new PGlite();
await pg.waitReady;
parentPort.on('message', ({ id, port }) => {
  const namespace = 'fixture_' + id;
  const path = 'SET LOCAL search_path = pg_catalog, ' + namespace;
  port.on('message', async ({ op, args, flag }) => {
    let activeQuery = '';
    try {
      let results = [];
      if (op === 'init') {
        // Each fixture owns a namespace, including the search_path of its triggers.
        await pg.transaction(tx => tx.exec(schema.replace(/\bnewspull\b/g, namespace)));
      } else if (op === 'close') {
        await pg.exec('DROP SCHEMA ' + namespace + ' CASCADE');
      } else {
        results = await pg.transaction(async tx => {
          await tx.exec(path);
          if (op === 'exec') { await tx.exec(args); return []; }
          const batch = [];
          for (const { sql, values } of args) {
            activeQuery = sql;
            const { rows, affectedRows } = await tx.query(sql, values);
            batch.push({ results: rows, meta: { changes: affectedRows, rows_read: 0, rows_written: 0 } });
          }
          return batch;
        });
      }
      port.postMessage({ results });
    } catch (error) {
      port.postMessage({ error: error.message + (activeQuery ? '\n' + activeQuery : '') });
    } finally {
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
      if (op === 'close') port.close();
    }
  });
});
