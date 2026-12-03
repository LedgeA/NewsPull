import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { publishedGroupReferences, retainedColumns } from './retained.mjs';
import { connect, insertRows, lockEmptyTarget, rebuildSearch, reportFailure, restorePublishedGroups, verifyCounts, verifySanitized } from './archive-store.mjs';

const version = 'NewsPull retained PostgreSQL archive v1';
const names = Object.keys(retainedColumns);
const emptyCounts = () => Object.fromEntries(names.map(name => [name, 0]));

export async function exportArchive(query, file) {
  await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  await query('SET LOCAL search_path = pg_catalog, newspull');
  writeFileSync(file, JSON.stringify(version) + '\n', { flag: 'wx', mode: 0o600 });
  const digest = createHash('sha256');
  const counts = emptyCounts();
  for (const table of names) {
    const columns = retainedColumns[table];
    const publishedReference = publishedGroupReferences[table];
    const filter = publishedReference ? ' WHERE ' + publishedReference + ' IN (SELECT id FROM stories)' : '';
    const order = table === 'research_papers' ? ' ORDER BY created_order' : '';
    await query('DECLARE archive_rows NO SCROLL CURSOR FOR SELECT ' + columns.join(', ') + ' FROM ' + table + filter + order);
    for (;;) {
      const rows = await query('FETCH FORWARD 64 FROM archive_rows');
      if (!rows.length) break;
      const block = rows.map(row => JSON.stringify([table, columns.map(col => row[col])]) + '\n').join('');
      digest.update(block);
      appendFileSync(file, block);
      counts[table] += rows.length;
    }
    await query('CLOSE archive_rows');
  }
  appendFileSync(file, JSON.stringify({ counts, sha256: digest.digest('hex') }) + '\n');
}

export async function restoreArchive(query, file) {
  await lockEmptyTarget(query);
  const counts = emptyCounts();
  const digest = createHash('sha256');
  let header = false;
  let footer;
  let table;
  let pending = [];
  async function flush() {
    if (pending.length) await insertRows(query, table, retainedColumns[table], pending);
    pending = [];
  }
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    let record;
    try { record = JSON.parse(line); } catch { throw new Error('Malformed archive record.'); }
    if (!header) {
      if (record !== version) throw new Error('Archive version differs. Use the checkout that created this backup.');
      header = true;
      continue;
    }
    if (footer) throw new Error('Data follows archive footer.');
    if (!Array.isArray(record)) {
      if (!record || typeof record !== 'object') throw new Error('Malformed archive footer.');
      footer = record;
      continue;
    }
    const [name, values] = record;
    if (record.length !== 2 || !Object.hasOwn(retainedColumns, name) || !Array.isArray(values) || values.length !== retainedColumns[name].length)
      throw new Error('Unexpected archive table or row format.');
    if (name !== table) {
      if (names.indexOf(name) < names.indexOf(table)) throw new Error('Archive tables are out of order.');
      await flush();
      table = name;
    }
    digest.update(line + '\n');
    pending.push(Object.fromEntries(retainedColumns[name].map((column, i) => [column, values[i]])));
    counts[name]++;
    if (pending.length >= 64) await flush();
  }
  await flush();
  if (!footer || digest.digest('hex') !== footer.sha256 || names.some(table => footer.counts?.[table] !== counts[table]))
    throw new Error('Archive integrity or row count mismatch.');
  await verifyCounts(query, counts);
  await restorePublishedGroups(query);
  await rebuildSearch(query);
  await verifySanitized(query);
  return counts;
}

function gpg(args) {
  const result = spawnSync('gpg', args, { stdio: ['inherit', 'ignore', 'inherit'] });
  if (result.status !== 0) throw new Error('GPG operation failed.');
}

export function encryptArchive(payload, archive, recipient) {
  const output = mkdtempSync(join(dirname(archive), '.newspull-encrypted-'));
  try {
    const encrypted = join(output, 'archive.gpg');
    gpg(['--batch', '--no-tty', '--trust-model', 'always', '--recipient', recipient, '--output', encrypted, '--encrypt', payload]);
    linkSync(encrypted, archive);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

export function decryptArchive(archive, payload) {
  gpg(['--output', payload, '--decrypt', archive]);
}

async function main() {
  const [action, archiveFile, recipient, ...extra] = process.argv.slice(2);
  if (!archiveFile || extra.length || (action === 'export' ? !/^(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})$/.test(recipient ?? '')
    : action !== 'restore' || recipient !== undefined))
    throw new Error('Usage: node ops/reader/backup.mjs export|restore ARCHIVE [GPG_RECIPIENT_FINGERPRINT for export]');
  const archive = resolve(archiveFile);
  if (action === 'export' && existsSync(archive)) throw new Error('Archive destination already exists.');
  process.umask(0o077);
  const client = connect();
  const scratch = mkdtempSync(join(tmpdir(), 'newspull-retained-'));
  const payload = join(scratch, 'archive.jsonl');
  try {
    if (action === 'restore') {
      decryptArchive(archive, payload);
      const counts = await client.begin(tx => restoreArchive((sql, params) => tx.unsafe(sql, params ?? []), payload));
      console.log('Committed verified archive restore. Retained rows per table:', counts);
    } else {
      await client.begin(tx => exportArchive((sql, params) => tx.unsafe(sql, params ?? []), payload));
      encryptArchive(payload, archive, recipient);
      console.log('Wrote encrypted archive to ' + archive);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(reportFailure);
