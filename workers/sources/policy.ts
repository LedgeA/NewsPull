import { CLOUDFLARE_BLOG_FEED } from '../cloudflare-blog.ts';

export interface NewsSource { id: string; name: string; kind: string; url: string; individual?: boolean }
export interface NewsPublicationRange { startMs: number; endMs: number; day: string }
export interface NewsCandidate { url: string; title: string; publishedMs: number | null; publishedRange?: NewsPublicationRange; author?: string; body?: string; researchReferences?: string[] }
export interface NewsDiscovery { entries: NewsCandidate[]; state?: 'ok' | 'held' | 'partial'; detail?: string }
export interface NewsText { body: string; publishedMs?: number | null; publishedRange?: NewsPublicationRange; author?: string; url?: string; researchReferences?: string[] }

export const MAX_CANDIDATES = 100;
export const MAX_WRITTEN_LENGTH = 65_000;

export const INITIAL_NEWS_SOURCES: NewsSource[] = [
  { id: 'cloudflare-blog', name: 'Cloudflare Blog', kind: 'cloudflare-blog', url: CLOUDFLARE_BLOG_FEED },
  { id: 'cloudflare-changelog', name: 'Cloudflare Changelog', kind: 'cloudflare-changelog', url: 'https://developers.cloudflare.com/changelog/rss/index.xml' },
  { id: 'vercel-atom', name: 'Vercel Blog and Changelog', kind: 'vercel-atom', url: 'https://vercel.com/atom' },
  { id: 'vercel-community', name: 'Vercel Community Announcements', kind: 'discourse', url: 'https://community.vercel.com/c/announcements/27.rss' },
  { id: 'anthropic-engineering', name: 'Anthropic Engineering', kind: 'anthropic-index', url: 'https://www.anthropic.com/engineering' },
  { id: 'openai-news', name: 'OpenAI News', kind: 'openai-rss', url: 'https://openai.com/news/rss.xml' },
  { id: 'anthropic-news', name: 'Anthropic Newsroom', kind: 'anthropic-index', url: 'https://www.anthropic.com/news' },
  { id: 'anthropic-research', name: 'Anthropic Research', kind: 'anthropic-index', url: 'https://www.anthropic.com/research' },
  { id: 'bluesky:anthropic.com', name: 'Anthropic on Bluesky', kind: 'bluesky', url: 'https://bsky.app/profile/anthropic.com' },
  { id: 'karpathy-bear', name: 'Andrej Karpathy on Bear Blog', kind: 'karpathy-atom', url: 'https://karpathy.bearblog.dev/feed/', individual: true },
  { id: 'karpathy-github', name: 'Andrej Karpathy on GitHub Pages', kind: 'karpathy-rss', url: 'https://karpathy.github.io/feed.xml', individual: true },
  { id: 'karpathy-blog', name: 'Andrej Karpathy Blog', kind: 'karpathy-index', url: 'https://karpathy.ai/blog/', individual: true },
  { id: 'karpathy-medium', name: 'Andrej Karpathy on Medium', kind: 'medium-rss', url: 'https://karpathy.medium.com/feed', individual: true },
  { id: 'standup-transcripts', name: 'The Standup', kind: 'standup-transcripts', url: 'https://thestanduppod.com/feed.xml' },
  { id: 'ai-engineer-transcripts', name: 'AI Engineer Transcripts', kind: 'ai-engineer-transcripts', url: 'https://ai.engineer/api/data/transcripts?format=json' },
  { id: 'deepmind-blog', name: 'Google DeepMind Blog', kind: 'deepmind-rss', url: 'https://deepmind.google/blog/rss.xml' },
];

const aliases: Record<string, string> = {
  'cloudflare-blog': 'rss', 'cloudflare-changelog': 'rss', 'openai-rss': 'rss', 'deepmind-rss': 'rss',
  'medium-rss': 'rss', 'karpathy-rss': 'rss', 'karpathy-atom': 'atom', 'vercel-atom': 'atom',
  'anthropic-index': 'index', 'karpathy-index': 'index', 'standup-transcripts': 'transcript',
  'ai-engineer-transcripts': 'transcript', discourse: 'rss',
};

const repoPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;
const didPattern = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/;
const handlePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const isDid = (value: unknown): value is string => typeof value === 'string' && didPattern.test(value);

export function publicHttps(raw: string, base?: string): URL | null {
  if (!raw || raw.length > 2_048 || /[\u0000-\u0020\u007f\\]/.test(raw) ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|[?#]|$)/i.test(raw)) return null;
  try {
    const parsed = new URL(raw, base);
    if (parsed.protocol === 'https:' && !parsed.port && !parsed.username && !parsed.password) return parsed;
  } catch { /* malformed URL */ }
  return null;
}

function routeHost(url: URL, host: string, path: RegExp) {
  return url.hostname === host && path.test(url.pathname);
}

function parseRegistration(url: string, kind: string): NewsSource | null {
  if (kind === 'github') {
    const parsed = publicHttps(url);
    const repo = (parsed?.origin === 'https://github.com' && !parsed.search && !parsed.hash
      ? /^\/([^/]+\/[^/]+)\/?$/.exec(parsed.pathname)?.[1] : url)?.toLowerCase();
    if (!repo || !repoPattern.test(repo) || /\/(?:\.{1,2}|.*\.git)$/.test(repo)) return null;
    return { id: `github:${repo}`, kind, name: repo, url: `https://github.com/${repo}` };
  }
  if (kind === 'bluesky') {
    const parsed = publicHttps(url);
    const actor = (parsed?.origin === 'https://bsky.app' && !parsed.search && !parsed.hash
      ? /^\/profile\/([^/]+)\/?$/.exec(parsed.pathname)?.[1] : url.replace(/^@/, ''))?.toLowerCase();
    if (!actor || actor.length > 253 || !(handlePattern.test(actor) || isDid(actor))) return null;
    return { id: `bluesky:${actor}`, kind, name: `@${actor}`, url: `https://bsky.app/profile/${actor}` };
  }
  const parsed = publicHttps(url);
  if (!parsed || parsed.hash) return null;
  const reviewed = INITIAL_NEWS_SOURCES.find((source) => source.url === parsed.href &&
    (source.kind === kind || aliases[source.kind] === kind));
  if (reviewed) return reviewed;
  if (parsed.search) return null;
  if (['discourse', 'rss'].includes(kind) && routeHost(parsed, 'community.vercel.com', /^\/c\/[a-z0-9-]+(?:\/[a-z0-9-]+)?\/[1-9]\d{0,9}\.rss$/)) {
    return { id: `discourse:${parsed.pathname.split('/').at(-1)!.slice(0, -4)}`, kind: 'discourse',
      name: 'Vercel Community', url: parsed.href };
  }
  if (['cloudflare-changelog', 'rss'].includes(kind) &&
      routeHost(parsed, 'developers.cloudflare.com', /^\/changelog\/rss\/[a-z0-9-]+\.xml$/)) {
    return { id: `cloudflare-changelog:${parsed.pathname.split('/').at(-1)!.slice(0, -4)}`,
      kind: 'cloudflare-changelog', name: 'Cloudflare Changelog', url: parsed.href };
  }
  return null;
}

export function parseAddedSource(input: unknown): NewsSource | null {
  if (!input || typeof input !== 'object') return null;
  const { url, kind, name, individual } = input as Record<string, unknown>;
  if (typeof url !== 'string' || typeof kind !== 'string' || kind.length > 40 ||
      (name !== undefined && (typeof name !== 'string' || name.trim().length > 100)) ||
      (individual !== undefined && typeof individual !== 'boolean')) return null;
  const registration = parseRegistration(url.trim(), kind.trim().toLowerCase());
  if (!registration) return null;
  const initial = INITIAL_NEWS_SOURCES.find((source) => source.id === registration.id);
  return { ...registration, ...(initial ?? {}), ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
    ...(typeof individual === 'boolean' ? { individual } : {}) };
}

export function sourceIsApproved(source: NewsSource): boolean {
  const registration = parseRegistration(source.url, source.kind);
  return registration?.url === source.url && registration.kind === source.kind;
}

export function articleUrl(source: NewsSource, raw: string, base = source.url): URL | null {
  // This legacy feed publishes HTTP links for Pages articles served openly over HTTPS.
  if (source.kind === 'karpathy-rss') raw = raw.replace(/^http:\/\/karpathy\.github\.io\//i, 'https://karpathy.github.io/');
  const url = publicHttps(raw, base);
  if (!url) return null;
  const articleRoutes: Record<string, [string, RegExp]> = {
    'cloudflare-blog': ['blog.cloudflare.com', /^\/(?!rss\/?$)[a-z0-9][a-z0-9-]+\/$/],
    'cloudflare-changelog': ['developers.cloudflare.com', /^\/changelog\/(?:post\/[a-z0-9-]+|\d{4}-\d{2}-\d{2}-[a-z0-9-]+)\/?$/],
    'vercel-atom': ['vercel.com', /^\/(?:blog|changelog)\/[a-z0-9][a-z0-9-]*\/?$/i],
    discourse: ['community.vercel.com', /^\/t\/[a-z0-9-]+\/[1-9]\d{0,9}\/?$/i],
    'anthropic-index': ['www.anthropic.com', /^\/(?:(?:engineering|news|research|features|institute)\/[a-z0-9-]+|claude-(?:opus|sonnet|haiku|fable|mythos)-[a-z0-9-]+)\/?$/i],
    'openai-rss': ['openai.com', /^\/(?:index|research|business\/customer-stories|academy|global-affairs|ads|signals)\/[a-z0-9-]+\/?$/i],
    'karpathy-atom': ['karpathy.bearblog.dev', /^\/(?!feed\/?$)[a-z0-9-]+\/?$/i],
    'karpathy-rss': ['karpathy.github.io', /^\/\d{4}\/\d\d\/\d\d\/[a-z0-9-]+\/?$/i],
    'karpathy-index': ['karpathy.ai', /^\/blog\/(?!index\.html$)[a-z0-9_-]+\.html$/i],
    'medium-rss': ['karpathy.medium.com', /^\/[a-z0-9-]+-[a-f0-9]{12}\/?$/i],
    'deepmind-rss': ['deepmind.google', /^\/blog\/[a-z0-9-]+\/?$/i],
  };
  const route = articleRoutes[source.kind];
  if (!route || !routeHost(url, ...route)) return null;
  url.hash = '';
  for (const param of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i.test(param)) url.searchParams.delete(param);
  }
  if (source.kind === 'medium-rss' && url.searchParams.get('source')?.startsWith('rss-')) url.searchParams.delete('source');
  return url;
}

export function publicationTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const iso = /^(\d{4})-(\d\d)-(\d\d)[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i.exec(text);
  const rss = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+\d\d:\d\d(?::\d\d)?\s+(?:GMT|UTC|[+-]\d{4})$/i.exec(text);
  if (!iso && !rss) return null;
  const month = iso ? Number(iso[2]) : ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(rss![2].toLowerCase()) + 1;
  const year = Number(iso?.[1] ?? rss?.[3]);
  const day = Number(iso?.[3] ?? rss?.[1]);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const instant = Date.parse(text);
  return Number.isSafeInteger(instant) ? instant : null;
}

const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const hour = 3_600_000;

export function publicationDayRange(value: unknown): NewsPublicationRange | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
  const display = /^([a-z]{3,9}) (\d{1,2}),? (\d{4})$/i.exec(text);
  if (!iso && !display) return null;
  const month = iso ? Number(iso[2]) : months.findIndex((name) => [name, name.slice(0, 3)].includes(display![1].toLowerCase())) + 1;
  const year = Number(iso?.[1] ?? display?.[3]);
  const day = Number(iso?.[3] ?? display?.[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const midnight = date.getTime();
  // A date without a publisher timezone must fit across UTC−12 through UTC+14.
  return { startMs: midnight - 14 * hour, endMs: midnight + 36 * hour - 1, day: date.toISOString().slice(0, 10) };
}

export function boundedDiscovery(entries: Iterable<NewsCandidate>, detail?: string): NewsDiscovery {
  const candidates = [...entries];
  if (candidates.length > MAX_CANDIDATES) detail = 'The discovery limit was reached before all candidates could be staged.';
  return { entries: candidates.slice(0, MAX_CANDIDATES), ...(detail ? { state: 'partial', detail } : { state: 'ok' }) };
}
