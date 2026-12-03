import { SourceError } from '../cloudflare-blog.ts';
import type { CollectionWindow } from '../../src/shared/manila.ts';
import { articleUrl, boundedDiscovery, MAX_WRITTEN_LENGTH, publicationDayRange, publicationTime } from './policy.ts';
import type { NewsCandidate, NewsPublicationRange, NewsSource, NewsText } from './policy.ts';
import { HTML_TYPES, objectValue, sourceBytes, sourceResponse } from './network.ts';
import { canonicalResearchReference, MAX_RESEARCH_REFERENCES, researchReferences } from './references.ts';

type Tag = { getAttribute(name: string): string | null; remove(): void; onEndTag(handler: () => void): void };
type Chunk = { text: string; lastInTextNode: boolean };
declare class HTMLRewriter {
  on(selector: string, handlers: { element?(tag: Tag): void; text?(chunk: Chunk): void }): HTMLRewriter;
  transform(response: Response): Response;
}

const blocks = ['p', 'li', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'figcaption', 'tr', 'blockquote', 'br'];
const noise = 'script, style, noscript, iframe, svg, video, audio, nav, button, [aria-hidden="true"]';
const htmlBytes = 1_250_000;
const entities: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  ndash: '–', mdash: '—', hellip: '…', bull: '•', copy: '©', reg: '®', trade: '™', middot: '·',
};

function decodeEntities(value: string) {
  return value.replace(/&(?:#([0-9]{1,7})|#x([a-f0-9]{1,6})|([a-z][a-z0-9]{1,15}));/gi, (all, decimal, hex, named) => {
    if (named) return entities[named] ?? all;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : all;
  });
}

function cleanText(value: string) {
  return decodeEntities(value).replace(/\u00a0/g, ' ').split('\n')
    .map((line) => line.replace(/[\t\r ]+/g, ' ').trim()).filter(Boolean).join('\n');
}

function written(value: string) {
  const body = cleanText(value);
  return body.length >= 20 && body.length <= MAX_WRITTEN_LENGTH && /\p{L}/u.test(body) ? body : null;
}

function articleCapture(rewriter: HTMLRewriter, selector: string) {
  const parts: string[] = [];
  const anchors = new Set<string>();
  rewriter.on(`${selector} a[href]`, { element: (tag) => {
    if (anchors.size >= MAX_RESEARCH_REFERENCES) return;
    const reference = canonicalResearchReference(decodeEntities(tag.getAttribute('href')!));
    if (reference) anchors.add(reference);
  } });
  let length = 0;
  let blockCount = 0;
  rewriter.on(selector, { text: ({ text }) => {
    if (length <= MAX_WRITTEN_LENGTH * 2) parts.push(text);
    length += text.length;
  } });
  rewriter.on(blocks.map((tag) => `${selector} ${tag}`).join(', '), {
    element: () => {
      if (++blockCount <= 15_000 && length <= MAX_WRITTEN_LENGTH * 2) parts.push('\n');
    },
  });
  return () => readWritten(length <= MAX_WRITTEN_LENGTH * 2 && blockCount <= 15_000 ? parts.join('') : '', anchors);
}

function readWritten(raw: string, anchors?: Iterable<string>): NewsText | null {
  const body = written(raw);
  if (!body) return null;
  const references = researchReferences(body, anchors);
  return { body, ...(references.length ? { researchReferences: references } : {}) };
}

function htmlResponse(body: BodyInit) {
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

async function rewrite(rewriter: HTMLRewriter, response: Response) {
  try { for await (const chunk of rewriter.transform(response).body!) void chunk; }
  catch { throw new SourceError('Publisher HTML could not be parsed'); }
}

export async function fragmentContent(html: string) {
  if (!/[<>]/.test(html)) return readWritten(html);
  const cleaner = new HTMLRewriter().on(noise, { element: (tag) => tag.remove() });
  const rewriter = new HTMLRewriter();
  const body = articleCapture(rewriter, 'body');
  await rewrite(rewriter, cleaner.transform(htmlResponse(`<!doctype html><html><body>${html}</body></html>`)));
  return body();
}

const pageScopes: Record<string, readonly string[]> = {
  'cloudflare-changelog': ['article .docs-content', 'article .sl-markdown-content'],
  'vercel-atom': ['article > div > div.contents', 'article'],
  'anthropic-index': ['article [class$="_ContentWrapper"]', 'article [class*="_ContentWrapper "]', 'main article'],
  'openai-rss': ['main article [data-toc-content]', 'main article'],
  'karpathy-atom': ['main'],
  'karpathy-rss': ['.post-content', 'article'],
  'karpathy-index': ['#main'],
  'deepmind-rss': ['main#page-content section.grid', 'main#page-content article'],
};

function articleSchema(value: unknown): Record<string, unknown>[] {
  const node = objectValue(value);
  const list = Array.isArray(value) ? value : node && Array.isArray(node['@graph']) ? node['@graph'] : [value];
  return list.slice(0, 60).flatMap((item) => {
    const entry = objectValue(item);
    const types = Array.isArray(entry?.['@type']) ? entry['@type'] : [entry?.['@type']];
    return entry && types.some((type) => typeof type === 'string' && /(?:^|\/)(?:Article|NewsArticle|BlogPosting|TechArticle|Report)$/i.test(type)) ? [entry] : [];
  });
}

function authorName(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim().slice(0, 200) || undefined;
  const authors = Array.isArray(value) ? value : [value];
  const joined = authors.slice(0, 6).map((entry) => objectValue(entry)?.name)
    .filter((name): name is string => typeof name === 'string' && Boolean(name.trim())).join(', ');
  return joined.trim().slice(0, 200) || undefined;
}

export async function readArticle(source: NewsSource, candidate: NewsCandidate, fetcher: typeof fetch): Promise<NewsText | null> {
  const original = articleUrl(source, candidate.url);
  const scopes = pageScopes[source.kind];
  if (!original || !scopes) return null;
  const { response, url } = await sourceResponse(original, fetcher, HTML_TYPES, (href, base) => articleUrl(source, href, base));
  const bytes = await sourceBytes(response, htmlBytes);
  const rewriter = new HTMLRewriter();
  const bodyRewriter = new HTMLRewriter();
  const bodies = scopes.map((selector) => articleCapture(bodyRewriter, selector));
  const schemas: Record<string, unknown>[] = [];
  const explicitDates: number[] = [];
  const times: number[] = [];
  const explicitDays = new Map<string, NewsPublicationRange>();
  const visibleDays = new Map<string, NewsPublicationRange>();
  const readDate = (value: unknown, instants: number[], days: Map<string, NewsPublicationRange>) => {
    const instant = publicationTime(value);
    if (instant !== null) { instants.push(instant); return; }
    const range = publicationDayRange(value);
    if (range) days.set(range.day, range);
  };
  let canonical = url;
  let invalidCanonical = false;
  let blocked = false;
  let author: string | undefined;
  let json = '';
  rewriter
    .on('script[type="application/ld+json"]', {
      element: (tag) => {
        json = '';
        tag.onEndTag(() => {
          if (!json || json.length > 25_000 || schemas.length > 30) return;
          try { schemas.push(...articleSchema(JSON.parse(json))); }
          catch { /* Some pages contain unrelated invalid JSON-LD. */ }
        });
      },
      text: ({ text }) => { if (json.length <= 25_000) json += text; },
    })
    .on(noise + ', article aside, [hidden], article [class$="_ConstellationPanelSlot"]', {
      element: (tag) => tag.remove(),
    })
    .on('link[rel="canonical"][href]', { element: (tag) => {
      const verified = articleUrl(source, tag.getAttribute('href')!, url.href);
      if (verified) canonical = verified;
      else invalidCanonical = true;
    } })
    .on('meta[property="article:published_time"], meta[itemprop="datePublished"], meta[name="datePublished"]', {
      element: (tag) => readDate(tag.getAttribute('content'), explicitDates, explicitDays),
    })
    .on('meta[name="author"], meta[property="article:author"]', { element: (tag) => { author ??= authorName(tag.getAttribute('content')); } })
    .on('[data-paywall], [data-testid="paywall"]', { element: () => { blocked = true; } });

  if (source.kind === 'vercel-atom') {
    rewriter.on('aside time[datetime], article time[datetime]', { element: (tag) => {
      readDate(tag.getAttribute('datetime'), times, visibleDays);
    } });
  }
  if (source.kind === 'anthropic-index') {
    rewriter.on('main article time[datetime], main section[class$="_hero"] time[datetime]', {
      element: (tag) => readDate(tag.getAttribute('datetime'), times, visibleDays),
    });
  }
  if (source.kind === 'karpathy-index') {
    let label = '';
    let found = false;
    let inFirst = false;
    rewriter.on('#main > h2', {
      element: (tag) => {
        if (found) return;
        found = inFirst = true;
        tag.onEndTag(() => { inFirst = false; readDate(label, times, visibleDays); });
      },
      text: ({ text }) => { if (inFirst && label.length < 80) label += text.slice(0, 80); },
    });
  }

  // Complete removal before selecting body text and links. HTMLRewriter handlers see the original nodes in the same pass.
  await rewrite(bodyRewriter, rewriter.transform(htmlResponse(bytes)));
  if (invalidCanonical) throw new SourceError('Article canonical URL is outside the approved route');
  for (const schema of schemas) {
    blocked ||= schema.isAccessibleForFree === false || schema.isAccessibleForFree === 'false';
    readDate(schema.datePublished, explicitDates, explicitDays);
    author ??= authorName(schema.author);
  }
  if (blocked) return null;
  const content = bodies.map((capture) => capture()).find((value) => value !== null);
  if (!content) return null;
  const dates = explicitDates.length || explicitDays.size ? [...new Set(explicitDates)] : [...new Set(times)];
  // Known feed publication dates remain authoritative when a page exposes only a calendar day or no date.
  const publishedMs = candidate.publishedMs ?? (dates.length === 1 ? dates[0] : null);
  const days = explicitDays.size ? explicitDays : visibleDays;
  const publishedRange = publishedMs === null && !dates.length && days.size === 1 ? days.values().next().value : undefined;
  return { ...content, publishedMs, ...(publishedRange ? { publishedRange } : {}), ...(author ? { author } : {}),
    ...(canonical.href !== candidate.url ? { url: canonical.href } : {}) };
}

interface IndexLink extends NewsCandidate { hint: number | null }

export async function discoverIndex(source: NewsSource, window: CollectionWindow, fetcher: typeof fetch) {
  const { response } = await sourceResponse(new URL(source.url), fetcher, HTML_TYPES);
  const bytes = await sourceBytes(response, htmlBytes);
  const rewriter = new HTMLRewriter().on(noise, { element: (tag) => tag.remove() });
  const articleScopes = source.kind === 'karpathy-index' ? ['#main .post'] :
    ['main li[class$="_row"]', 'main article[class]', 'main [class$="_carousel-info-body"]', 'main [class*="_carousel-info-body "]'];
  const dateSelectors = source.kind === 'karpathy-index' ? '.post-date' : 'time';
  const candidates = new Map<string, IndexLink>();

  for (const scope of articleScopes) {
    type Card = { date: string; datetime: string; links: IndexLink[] };
    let card: Card | null = null;
    rewriter.on(scope, { element: (tag) => {
      const item: Card = { date: '', datetime: '', links: [] };
      card = item;
      tag.onEndTag(() => {
        const publishedRange = publicationDayRange(item.datetime) ?? publicationDayRange(item.date);
        const hint = publicationTime(item.datetime) ?? publishedRange?.startMs ?? null;
        for (const entry of item.links) {
          const stored = candidates.get(entry.url);
          if (!stored || (stored.hint === null && hint !== null)) {
            candidates.set(entry.url, { ...entry, hint, ...(publishedRange ? { publishedRange } : {}) });
          }
        }
        card = null;
      });
    } });
    rewriter.on(`${scope} ${dateSelectors}`, {
      element: (tag) => { if (card && !card.datetime) card.datetime = tag.getAttribute('datetime') ?? ''; },
      text: ({ text }) => { if (card && card.date.length < 100) card.date += text.slice(0, 100); },
    });
    const links = source.kind === 'karpathy-index' ? `${scope} .post-title a[href]` :
      scope.startsWith('main li') ? `${scope} a[class$="_title-link"][href]` : `${scope} a[href]`;
    let label = '';
    let headline = '';
    rewriter.on(links, {
      element: (tag) => {
        label = '';
        headline = '';
        const url = articleUrl(source, tag.getAttribute('href')!);
        const container = card;
        if (!url || !container || (!url.search && /^\/news\/(?:announcements|features|research|policy)\/?$/.test(url.pathname))) return;
        tag.onEndTag(() => {
          const title = cleanText(headline || label).replace(/\n/g, ' ').trim();
          if (title && !/^(?:read more|learn more|announcements|research|features|policy)$/i.test(title) && container.links.length < 12) {
            container.links.push({ url: url.href, title: title.slice(0, 300), publishedMs: null, hint: null,
              ...(source.kind === 'karpathy-index' ? { author: 'Andrej Karpathy' } : {}) });
          }
        });
      },
      text: ({ text }) => { if (label.length < 500) label += text.slice(0, 500); },
    });
    rewriter.on(`${links} h2, ${links} h3`, { text: ({ text }) => { if (headline.length < 500) headline += text.slice(0, 500); } });
  }

  await rewrite(rewriter, htmlResponse(bytes));
  if (!candidates.size) return { entries: [], state: 'partial' as const, detail: 'The publisher index did not expose readable article cards.' };
  // Displayed calendar dates act only as a coarse discovery hint. Allow any global UTC offset.
  const ordered = [...candidates.values()].filter(({ hint, publishedRange }) => hint === null ||
    ((publishedRange?.endMs ?? hint) >= window.startMs && hint <= window.cutoffMs))
    .sort((left, right) => (right.hint ?? -Infinity) - (left.hint ?? -Infinity));
  return boundedDiscovery(ordered.map(({ hint: _hint, ...entry }) => entry));
}
