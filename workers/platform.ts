export type SqlValue = string | number | null;

export interface SqlResult<T> {
  results: T[];
  meta: { changes: number; rows_read: number; rows_written: number };
}

export interface Statement {
  bind(...values: SqlValue[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<SqlResult<T>>;
  run(): Promise<SqlResult<unknown>>;
}

export interface Database {
  prepare(sql: string): Statement;
  batch<T = unknown>(statements: Statement[]): Promise<SqlResult<T>[]>;
}

export interface JobNotice { id: string }
export interface Queue {
  send(body: JobNotice): Promise<void>;
  sendBatch?(batch: { body: JobNotice }[]): Promise<void>;
}
export interface QueueBatch {
  messages: readonly { body: JobNotice; ack(): void; retry(options?: { delaySeconds: number }): void }[];
}
