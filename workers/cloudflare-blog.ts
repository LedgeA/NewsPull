import { SaxesParser } from 'saxes';
import { readBounded } from '../src/shared/bounded-response.ts';

export const CLOUDFLARE_BLOG_FEED = 'https://blog.cloudflare.com/rss/';
const host = 'blog.cloudflare.com';
const contentNamespace = 'http://purl.org/rss/1.0/modules/content/';

export interface SourceEntry { url: string; title: string; publishedMs: number }
export class SourceError extends Error {}

function storyUrl(raw: string, base = CLOUDFLARE_BLOG_FEED) {
  try {
    const url = new URL(raw, base);
    if (url.protocol !== 'https:' || url.host !== host || url.username || url.password ||
        !/^\/[a-z0-9][a-z0-9/-]+\/$/.test(url.pathname) || url.pathname === '/rss/') return null;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch { return null; }
}

export function parseBlogFeed(xml: string): SourceEntry[] {
  const parser = new SaxesParser({ xmlns: true });
  const entries: SourceEntry[] = [];
  let depth = 0;
  let item: Record<string, string> | undefined;
  let field: string | undefined;
  let inChannel = false;
  parser.on('doctype', () => { throw new Error('Unsupported RSS doctype'); });
  parser.on('opentag', (tag) => {
    depth++;
    if (depth > 64 || (depth === 1 && (tag.local !== 'rss' || tag.uri))) throw new Error('Invalid RSS');
    if (depth === 2) inChannel = tag.local === 'channel' && !tag.uri;
    if (inChannel && depth === 3 && tag.local === 'item' && !tag.uri) item = {};
    if (item && depth === 4) {
      if (!tag.uri && ['title', 'link', 'pubDate'].includes(tag.local)) field = tag.local;
      if (tag.local === 'encoded' && tag.uri === contentNamespace) item.encoded = 'yes';
    }
  });
  const append = (text: string) => {
    if (item && field && depth === 4) item[field] = ((item[field] ?? '') + text).slice(0, 2_000);
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (depth === 4) field = undefined;
    if (depth === 3 && item) {
      const title = item.title?.trim();
      const url = item.link && storyUrl(item.link.trim());
      const publishedMs = /\s(?:GMT|UTC|[+-]\d{4})$/i.test(item.pubDate?.trim() ?? '') ? Date.parse(item.pubDate) : NaN;
      if (url && title && Number.isSafeInteger(publishedMs) && item.encoded) entries.push({ url, title, publishedMs });
      item = undefined;
    }
    if (depth === 2) inChannel = false;
    depth--;
  });
  parser.write(xml).close();
  return entries;
}

export async function getBlogFeed(fetcher: typeof fetch = fetch) {
  let response: Response;
  try {
    response = await fetcher(CLOUDFLARE_BLOG_FEED, {
      redirect: 'manual', signal: AbortSignal.timeout(12_000), headers: { accept: 'application/rss+xml, text/xml' },
    });
  } catch { throw new SourceError('Cloudflare Blog feed request failed'); }
  if (!response.ok) throw new SourceError(`Cloudflare Blog feed returned HTTP ${response.status}`);
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = await readBounded(response, 650_000); }
  catch (error) {
    if (error instanceof RangeError) throw new SourceError('Cloudflare Blog feed exceeded the byte limit');
    if (error instanceof TypeError && error.message.includes('does not match its header')) {
      throw new SourceError('Cloudflare Blog feed length disagreed with its headers');
    }
    throw new SourceError('Cloudflare Blog feed response was incomplete');
  }
  try { return parseBlogFeed(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new SourceError('Cloudflare Blog feed did not contain valid RSS'); }
}

declare class HTMLRewriter {
  on(selector: string, handlers: { element?(element: { remove(): void }): void; text?(text: { text: string }): void }): HTMLRewriter;
  transform(response: Response): Response;
}

export async function getBlogArticle(rawUrl: string, fetcher: typeof fetch = fetch) {
  let url = storyUrl(rawUrl);
  let response: Response | undefined;
  for (let redirects = 0; url && redirects < 4; redirects++) {
    response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(12_000), headers: { accept: 'text/html' } });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const destination = response.headers.get('location');
    await response.body?.cancel();
    url = destination ? storyUrl(destination, url) : null;
    response = undefined;
  }
  if (!response || !response.headers.get('content-type')?.startsWith('text/html')) throw new Error('Article HTML unavailable');
  const bytes = await readBounded(response, 750_000);
  const parts: string[] = [];
  const root = 'article .post-content .article-content';
  let found = false;
  const block = ['p', 'li', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'figcaption', 'tr', 'blockquote', 'br']
    .map((tag) => `${root} ${tag}`).join(', ');
  const noise = ['script', 'style', 'button', 'svg', 'nav', 'footer', 'template', 'iframe', '[hidden]']
    .map((tag) => `${root} ${tag}`).join(', ');
  const article = new HTMLRewriter().on(noise, { element: (element) => element.remove() })
    .transform(new Response(bytes, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  // The outer post container also holds the site's tag chooser. Remove nested controls before reading the body.
  const parsed = new HTMLRewriter()
    .on(block, { element: () => { parts.push('\n'); } })
    .on(root, { element: () => { found = true; }, text: (chunk) => { parts.push(chunk.text); } })
    .transform(article);
  for await (const chunk of parsed.body!) void chunk;
  const body = parts.join('').split('\n').map((line) => line.replace(/[\t\r ]+/g, ' ').trim()).filter(Boolean).join('\n');
  if (!found || body.length < 200) throw new Error('Full article text unavailable');
  return body;
}

export async function fingerprint(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
