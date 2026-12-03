import { INITIAL_NEWS_SOURCES, parseAddedSource } from './sources.ts';
import type { NewsSource } from './sources.ts';
import type { Database } from './platform.ts';

export interface TrackedSource extends NewsSource { enabled: boolean }

interface SourceRow {
  id: string;
  name: string;
  kind: string;
  url: string;
  individual: number;
  enabled: number;
}

export async function trackedSources(db: Database): Promise<TrackedSource[]> {
  const { results } = await db.prepare('SELECT id, name, kind, url, individual, enabled FROM sources ORDER BY name, id').all<SourceRow>();
  const catalog = new Map(INITIAL_NEWS_SOURCES.map((source) => [source.id, { ...source, enabled: true }]));
  for (const row of results) catalog.set(row.id, { ...row, individual: Boolean(row.individual), enabled: Boolean(row.enabled) });
  return [...catalog.values()];
}

async function save(db: Database, source: TrackedSource) {
  await db.prepare(`INSERT INTO sources (id, name, kind, url, individual, enabled) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, url=excluded.url,
      individual=excluded.individual, enabled=excluded.enabled`)
    .bind(source.id, source.name, source.kind, source.url, Number(Boolean(source.individual)), Number(source.enabled)).run();
}

export async function addSource(db: Database, input: unknown) {
  const definition = parseAddedSource(input);
  if (!definition) return { error: 'This URL or account is outside the approved source list.', status: 400 };
  if (definition.id.length > 160 || definition.url.length > 1000 || definition.name.length > 120) {
    return { error: 'Source details are too long.', status: 400 };
  }
  const existing = await trackedSources(db);
  const matched = existing.find((source) => source.id === definition.id || source.url === definition.url);
  if (!matched && existing.length >= 100) return { error: 'NewsPull already has 100 registered sources.', status: 409 };
  if (!matched?.enabled && existing.filter(({ enabled }) => enabled).length >= 40) {
    return { error: 'Pause an unused source before enabling another.', status: 409 };
  }
  const saved = matched ? { ...matched, ...(definition.kind === 'bluesky' && definition.individual !== undefined
    ? { individual: definition.individual } : {}), enabled: true } : { ...definition, enabled: true };
  await save(db, saved);
  return saved;
}

export async function setSourceEnabled(db: Database, id: string, enabled: boolean) {
  const sources = await trackedSources(db);
  const match = sources.find((source) => source.id === id);
  if (!match) return null;
  if (enabled && !match.enabled && sources.filter((source) => source.enabled).length >= 40) {
    return { error: 'Pause an unused source before enabling another.', status: 409 };
  }
  await save(db, { ...match, enabled });
  return { ...match, enabled };
}
