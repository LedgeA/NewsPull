// Run PostgreSQL in a worker thread so tests can set up and inspect data synchronously.
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { bindQuery, databaseFromBatch } from '../workers/postgres-statements.ts';
import type { BoundQuery } from '../workers/postgres-statements.ts';
import type { SqlValue, SqlResult } from '../workers/platform.ts';

type Row = Record<string, string | number | null>;
type Result = SqlResult<Row>;

let service: Worker | undefined;
let nextId = 0;
export class TestDatabase {
  private id = ++nextId;
  private port: MessagePort;
  constructor() {
    service ??= new Worker(new URL('./postgres-service.mjs', import.meta.url));
    service.unref();
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    service.postMessage({ id: this.id, port: port2 }, [port2]);
    this.call('init');
  }
  private call(op: string, args?: unknown): Result[] {
    const flag = new Int32Array(new SharedArrayBuffer(4));
    this.port.postMessage({ op, args, flag });
    if (Atomics.wait(flag, 0, 0, 60_000) === 'timed-out') throw new Error('Postgres test service did not respond');
    const packet = receiveMessageOnPort(this.port)?.message;
    if (!packet || packet.error) throw new Error(packet?.error ?? 'Missing Postgres response');
    return packet.results;
  }
  batch(queries: BoundQuery[]) { return this.call('batch', queries); }
  exec(text: string) { this.call('exec', text); }
  prepare(text: string) {
    const run = (values: SqlValue[]) => this.batch([bindQuery(text, values)])[0];
    return {
      all: (...values: SqlValue[]) => run(values).results,
      get: (...values: SqlValue[]) => run(values).results[0],
      run: (...values: SqlValue[]) => ({ changes: run(values).meta.changes }),
    };
  }
  close() {
    if (!this.id) return;
    this.call('close');
    this.id = 0;
    this.port.close();
  }
  [Symbol.dispose]() { this.close(); }
}

export function localSql(database: TestDatabase) {
  return databaseFromBatch(async queries => database.batch(queries));
}
