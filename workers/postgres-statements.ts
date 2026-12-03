import type { Database, SqlResult, SqlValue, Statement } from './platform.ts';

export interface BoundQuery {
  sql: string;
  values: SqlValue[];
}

// Compact repeated or skipped parameter numbers. Explicit types keep standalone
// parameters in SELECT/VALUES well typed when the pooler uses unnamed statements.
export function bindQuery(template: string, bindings: SqlValue[]): BoundQuery {
  const values: SqlValue[] = [];
  const positions = new Map<number, number>();
  let anonymous = 0;
  const sql = template.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\?(\d*)/g, (match, digits: string | undefined) => {
    if (digits === undefined) return match;
    const index = digits ? Number(digits) - 1 : anonymous++;
    if (index < 0 || index >= bindings.length) throw new Error('Missing SQL parameter');
    let position = positions.get(index);
    const value = bindings[index];
    if (!position) {
      values.push(value);
      position = values.length;
      positions.set(index, position);
    }
    const type = typeof value === 'number' ? '::bigint' : typeof value === 'string' ? '::text' : '';
    return '$' + position + type;
  });
  return { sql, values };
}

export type ExecuteBatch = (queries: BoundQuery[]) => Promise<SqlResult<unknown>[]>;

export function databaseFromBatch(execute: ExecuteBatch): Database {
  const queries = new WeakMap<Statement, () => BoundQuery>();
  function prepare(template: string, values: SqlValue[]): Statement {
    const query = () => bindQuery(template, values);
    const run = async () => (await execute([query()]))[0];
    const statement: Statement = {
      bind: (...params) => prepare(template, params),
      async first<T>() { return ((await run()).results[0] ?? null) as T | null; },
      async all<T>() { return await run() as SqlResult<T>; },
      run,
    };
    // Preparing without bind values is valid until execution or replacement via bind().
    queries.set(statement, query);
    return statement;
  }
  return {
    prepare: (text) => prepare(text, []),
    async batch<T>(statements: Statement[]) {
      const bound = statements.map(statement => {
        const query = queries.get(statement);
        if (!query) throw new Error('Unbound or foreign statement in transaction');
        return query();
      });
      return await execute(bound) as SqlResult<T>[];
    },
  };
}
