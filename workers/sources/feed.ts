import { SaxesParser } from 'saxes';
import { isInWindow } from '../../src/shared/manila.ts';
import type { CollectionWindow } from '../../src/shared/manila.ts';
import { SourceError } from '../cloudflare-blog.ts';
import { fragmentContent } from './pages.ts';
import { sourceResponse, sourceText, XML_TYPES } from './network.ts';
import { articleUrl, boundedDiscovery, MAX_CANDIDATES, publicationTime } from './policy.ts';
import type { NewsCandidate, NewsSource } from './policy.ts';

const atom = 'http://www.w3.org/2005/Atom';
const dublinCore = 'http://purl.org/dc/elements/1.1/';
const content = 'http://purl.org/rss/1.0/modules/content/';
const maxItems = 3_500;
const maxField = 2_048;
const maxFeedBody = 220_000;
const rssFields = new Set(['title', 'link', 'pubDate']);
const atomFields = new Set(['title', 'published', 'updated']);

type FeedRow = Record<string, string>;
interface FeedEntry { entry: NewsCandidate; html?: string }

export async function discoverFeed(source: NewsSource, window: CollectionWindow, fetcher: typeof fetch) {
  const { response } = await sourceResponse(new URL(source.url), fetcher, XML_TYPES);
  const limit = source.kind === 'cloudflare-changelog' ? 11_000_000 : 1_800_000;
  const xml = await sourceText(response, limit);
  const entries = new Map<string, FeedEntry>();
  const inlineContent = ['medium-rss', 'karpathy-atom', 'karpathy-rss'].includes(source.kind);
  let uncovered = false;
  let overflow = false;
  const add = (row: FeedRow, format: 'rss' | 'atom') => {
    if (row.pubDate?.length > maxField || row.published?.length > maxField) return;
    const publishedMs = publicationTime(format === 'atom' ? row.published : row.pubDate);
    const updatedMs = format === 'atom' ? publicationTime(row.updated) : null;
    if (publishedMs !== null ? !isInWindow(publishedMs, window) : (updatedMs !== null && updatedMs < window.startMs)) return;
    const url = row.link && articleUrl(source, row.link.trim());
    const title = row.title?.trim();
    if (!url || !title || title.length > maxField || row.link.length > maxField ||
        (publishedMs === null && source.kind === 'medium-rss')) {
      uncovered = true;
      return;
    }
    if (entries.has(url.href)) return;
    if (entries.size >= MAX_CANDIDATES) {
      overflow = true;
      return;
    }
    const author = row.author?.trim() || (source.individual && source.kind.startsWith('karpathy-') ? 'Andrej Karpathy' : undefined);
    const entry = { url: url.href, title, publishedMs, ...(author ? { author } : {}) };
    entries.set(url.href, { entry, html: inlineContent && row.body?.length <= maxFeedBody ? row.body : undefined });
  };
  try { parseFeed(xml, inlineContent, add); }
  catch { throw new SourceError('Publisher feed did not contain valid bounded RSS or Atom'); }

  const candidates: NewsCandidate[] = [];
  for (const { entry, html } of entries.values()) {
    // Canonical pages supply publication times for undated entries and any unverified feed excerpts.
    if (entry.publishedMs !== null && html) {
      const written = await fragmentContent(html);
      if (written && !/(?:member-only (?:story|content)|continue reading on medium|read the full (?:story|article))\s*[.…!]*$/i.test(written.body)) {
        entry.body = written.body;
        if (written.researchReferences) entry.researchReferences = written.researchReferences;
      }
    }
    if (source.kind === 'medium-rss' && !entry.body) {
      uncovered = true;
      continue;
    }
    candidates.push(entry);
  }
  return boundedDiscovery(candidates, overflow ? 'The feed candidate limit was reached.' :
    uncovered ? 'Some potentially eligible feed entries lacked an approved article link, publication time, or full text.' : undefined);
}

function parseFeed(xml: string, inlineContent: boolean, onEntry: (entry: FeedRow, format: 'rss' | 'atom') => void) {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  let format: 'rss' | 'atom';
  let inChannel = false;
  let foundChannel = false;
  let count = 0;
  let entryDepth = 0;
  let row: FeedRow | undefined;
  let field: string | undefined;
  let fieldDepth = 0;
  parser.on('doctype', () => { throw new Error('Unexpected XML doctype'); });
  parser.on('opentag', (tag) => {
    depth++;
    if (depth > 48) throw new Error('Feed nesting exceeds the limit');
    if (depth === 1) {
      if (tag.local === 'rss' && !tag.uri) format = 'rss';
      else if (tag.local === 'feed' && tag.uri === atom) format = 'atom';
      else throw new Error('Unsupported feed root');
    }
    if (depth === 2 && format === 'rss') {
      inChannel = tag.local === 'channel' && !tag.uri;
      if (inChannel && foundChannel) throw new Error('Repeated RSS channel');
      if (inChannel) foundChannel = true;
    }
    const isItem = (format === 'rss' && inChannel && depth === 3 && tag.local === 'item' && !tag.uri) ||
      (format === 'atom' && depth === 2 && tag.local === 'entry' && tag.uri === atom);
    if (isItem) {
      if (++count > maxItems) throw new Error('Feed item count exceeds the limit');
      row = {};
      entryDepth = depth;
      return;
    }
    if (!row) return;
    if (format === 'atom' && depth === entryDepth + 2 && field === 'author-container' && tag.local === 'name' && tag.uri === atom) {
      field = 'author';
      fieldDepth = depth;
      return;
    }
    if (depth !== entryDepth + 1) return;
    fieldDepth = depth;
    if (format === 'rss') {
      if (!tag.uri && rssFields.has(tag.local)) field = tag.local;
      else if ((tag.local === 'creator' && tag.uri === dublinCore) || (tag.local === 'author' && !tag.uri)) field = 'author';
      else if (inlineContent && tag.local === 'encoded' && tag.uri === content) field = 'body';
    } else if (tag.uri === atom) {
      if (atomFields.has(tag.local)) field = tag.local;
      if (tag.local === 'author') field = 'author-container';
      if (inlineContent && tag.local === 'content' && !tag.attributes.src && tag.attributes.type?.value !== 'xhtml') field = 'body';
      if (tag.local === 'link' && (!tag.attributes.rel || tag.attributes.rel.value === 'alternate') && !row.link) {
        row.link = tag.attributes.href?.value ?? '';
      }
    }
  });
  const append = (value: string) => {
    if (!row || !field || field === 'author-container' || depth !== fieldDepth) return;
    const max = field === 'body' ? maxFeedBody : maxField;
    const current = row[field] ?? '';
    if (current.length <= max) row[field] = current + value.slice(0, max + 1 - current.length);
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (depth === fieldDepth) field = undefined;
    if (row && depth === entryDepth) {
      onEntry(row, format);
      row = undefined;
    }
    if (depth === 2) inChannel = false;
    depth--;
  });
  parser.write(xml).close();
  if (format! === 'rss' && !foundChannel) throw new Error('Missing RSS channel');
}
