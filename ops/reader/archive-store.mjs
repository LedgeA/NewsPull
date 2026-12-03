import postgres from 'postgres';
import { retainedColumns } from './retained.mjs';

// Parent tables precede their children. Self-referential group and story FKs
// are deferred to support genuine forward links in an exported snapshot.
const tables = [
  'articles', 'article_text', 'sources', 'refresh_runs', 'refresh_work', 'source_reports',
  'owner_sessions', 'jobs', 'model_usage', 'model_backoff', 'reader_genres', 'stories',
  'story_editions', 'story_sources', 'story_opinions', 'story_evidence', 'reading_state',
  'article_research_refs', 'editorial_groups', 'editorial_terms', 'editorial_items',
  'editorial_prior_evidence', 'editorial_catalog', 'editorial_screen_cache',
  'research_papers', 'research_identifiers', 'research_observations', 'research_iclr_scans',
];

export function connect() {
  const url = new URL(process.env.NEWSPULL_DATABASE_URL ?? '');
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Set NEWSPULL_DATABASE_URL to the recovery database.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const plainLocal = local && url.searchParams.get('sslmode') === 'disable';
  // URL SSL options must never downgrade verification for a hosted connection.
  for (const key of ['ssl', 'sslmode']) url.searchParams.delete(key);
  return postgres(url.href, { max: 1, prepare: false, ssl: plainLocal ? false : 'verify-full', onnotice: () => {},
    types: { int8: { to: 20, from: [20], serialize: String, parse: (value) => {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new Error('Integer exceeds safe transfer range.');
      return number;
    } } } });
}

export async function lockEmptyTarget(query) {
  await query('SET LOCAL search_path = pg_catalog, newspull');
  const liveTables = [...tables, 'story_search'];
  const inventory = await query("SELECT tablename FROM pg_tables WHERE schemaname = 'newspull'");
  if (inventory.length !== liveTables.length || inventory.some(row => !liveTables.includes(row.tablename)))
    throw new Error('Target tables differ from the NewsPull baseline. Use the matching checkout.');
  await query('LOCK TABLE ' + liveTables.join(', ') + ' IN ACCESS EXCLUSIVE MODE');
  const filled = liveTables.map(table => 'EXISTS (SELECT 1 FROM ' + table +
    (table === 'editorial_catalog' ? ' WHERE id <> 1 OR revision <> 0 OR change_token IS NOT NULL' : '') + ')');
  const [row] = await query('SELECT NOT EXISTS (SELECT 1 FROM editorial_catalog WHERE id = 1) OR ' + filled.join(' OR ') + ' AS filled');
  if (row.filled) throw new Error('Target must be a freshly initialized, empty NewsPull database.');
}

export async function insertRows(query, table, columns, rows) {
  if (!rows.length) return;
  // Identifiers come only from the fixed archive format or verified schema.
  // Application values always travel as parameters, including newlines and SQL fragments.
  const quoted = columns.map(col => {
    if (!/^[a-z][a-z_0-9]*$/.test(col)) throw new Error('Invalid column identifier.');
    return '"' + col + '"';
  }).join(', ');
  if (!tables.includes(table)) throw new Error('Unknown transfer table.');
  const values = [];
  const tuples = rows.map(row => '(' + columns.map(col => {
    const value = row[col];
    if (!(value === null || typeof value === 'string' || Number.isSafeInteger(value)))
      throw new Error('Unsupported value in ' + table + '.' + col);
    if (typeof value === 'string' && value.includes('\0')) throw new Error('NUL in ' + table + '.' + col + ' cannot be stored as PostgreSQL text.');
    values.push(value);
    return '$' + values.length;
  }).join(', ') + ')');
  const saved = await query('INSERT INTO ' + table + ' (' + quoted + ') VALUES ' + tuples.join(', ') + ' RETURNING ' + quoted, values);
  // Compare all fields, without logging any source data or relying on RETURNING order.
  const normalized = entries => entries.map(row => JSON.stringify(columns.map(col => row[col]))).sort();
  const expected = normalized(rows);
  const actual = normalized(saved);
  if (actual.length !== expected.length || actual.some((value, i) => value !== expected[i])) {
    throw new Error('Transferred values differ in ' + table);
  }
}

export async function rebuildSearch(query) {
  await query('INSERT INTO story_search(story_id, content) SELECT story_id, content FROM story_search_documents');
  const [check] = await query(`SELECT count(*)::int AS differences FROM story_search_documents d
    FULL JOIN story_search s USING(story_id) WHERE s.content IS DISTINCT FROM d.content`);
  if (check.differences) throw new Error('Search index verification failed.');
  await query('SET CONSTRAINTS ALL IMMEDIATE');
}

export async function verifyCounts(query, expected) {
  const names = Object.keys(expected);
  const counts = await query(names.map(t => "SELECT '" + t + "' AS name, count(*)::bigint AS n FROM " + t).join(' UNION ALL '));
  for (const { name, n } of counts) if (Number(n) !== expected[name]) throw new Error('Row count differs for ' + name);
}

export async function restorePublishedGroups(query) {
  await query(`INSERT INTO editorial_groups(id, related_story_id, anchor_title, updated_ms)
    SELECT s.id, s.related_story_id, a.title, greatest(a.published_ms, (
      SELECT max(member.published_ms) FROM story_sources ss JOIN articles member ON member.id = ss.article_id
      WHERE ss.story_id = s.id)) FROM stories s JOIN articles a ON a.id = s.id
    ON CONFLICT (id) DO UPDATE SET related_story_id = excluded.related_story_id`);
  await query(`INSERT INTO editorial_items(article_id, story_id, role, fingerprint)
    SELECT article_id, story_id, role, reviewed_fingerprint FROM story_sources`);
}

export async function verifySanitized(query) {
  const regenerated = ['editorial_catalog', 'reader_genres', 'editorial_items'];
  const transient = tables.filter(table => !(table in retainedColumns) && !regenerated.includes(table));
  await verifyCounts(query, Object.fromEntries(transient.map(table => [table, 0])));
}

// Driver errors may include a full rejected row or a connection URL.
export function reportFailure(error) {
  console.error(error.code ? 'Archive operation failed (' + error.code + '). Inspect destination counts before retrying.' : error.message);
  process.exitCode = 1;
}
