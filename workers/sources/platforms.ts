import { isInWindow } from '../../src/shared/manila.ts';
import type { CollectionWindow } from '../../src/shared/manila.ts';
import { SourceError } from '../cloudflare-blog.ts';
import { fragmentContent } from './pages.ts';
import { JSON_TYPES, objectValue, sourceJson, sourceResponse } from './network.ts';
import { articleUrl, boundedDiscovery, isDid, MAX_WRITTEN_LENGTH, publicationTime, publicHttps } from './policy.ts';
import type { NewsCandidate, NewsSource, NewsText } from './policy.ts';

function supportedText(value: unknown, max: number) {
  return typeof value === 'string' && value.length <= max ? value.trim() : '';
}

export async function discoverGitHub(source: NewsSource, window: CollectionWindow, fetcher: typeof fetch) {
  const repo = new URL(source.url).pathname;
  const entries = new Map<string, NewsCandidate>();
  let uncovered = false;
  let hasNext = false;
  for (let page = 1; page <= 3; page++) {
    const api = new URL(`https://api.github.com/repos${repo}/releases?per_page=30&page=${page}`);
    const { response } = await sourceResponse(api, fetcher, JSON_TYPES);
    const releases = await sourceJson(response, 1_500_000);
    if (!Array.isArray(releases) || releases.length > 30) throw new SourceError('GitHub returned an invalid releases page');
    hasNext = /;\s*rel="?next"?(?:\s*[,;]|$)/i.test(response.headers.get('link') ?? '');
    for (const item of releases) {
      const release = objectValue(item);
      if (!release || release.draft !== false) continue;
      const publishedMs = publicationTime(release.published_at);
      if (publishedMs === null) { uncovered = true; continue; }
      if (!isInWindow(publishedMs, window)) continue;
      const rawUrl = typeof release.html_url === 'string' ? publicHttps(release.html_url) : null;
      const path = rawUrl?.pathname.slice(repo.length);
      const title = supportedText(release.name, 300) || supportedText(release.tag_name, 300);
      const body = supportedText(release.body, MAX_WRITTEN_LENGTH);
      if (!rawUrl || rawUrl.origin !== 'https://github.com' || rawUrl.pathname.slice(0, repo.length).toLowerCase() !== repo ||
          !path || !/^\/releases\/tag\/(?:[-a-z0-9._~!$&'()+,;=:@/]|%[0-9a-f]{2})+$/i.test(path) || !title) {
        uncovered = true;
        continue;
      }
      if (!body) {
        uncovered ||= typeof release.body === 'string' && Boolean(release.body.trim());
        continue;
      }
      const url = `https://github.com${repo}${path}`;
      const author = supportedText(objectValue(release.author)?.login, 100);
      entries.set(url, { url, title, publishedMs, body, ...(author ? { author } : {}) });
    }
    if (!hasNext) break;
  }
  return boundedDiscovery(entries.values(), hasNext ? 'The GitHub releases page limit was reached.' :
    uncovered ? 'Some releases lacked an approved permalink, publication time, or readable body within the text limit.' : undefined);
}

const appview = 'https://public.api.bsky.app';
const authorFeed = '/xrpc/app.bsky.feed.getAuthorFeed';
const actorProfile = '/xrpc/app.bsky.actor.getProfile';

export async function discoverBluesky(source: NewsSource, window: CollectionWindow, fetcher: typeof fetch) {
  const actor = new URL(source.url).pathname.slice('/profile/'.length);
  const profileUrl = new URL(actorProfile, appview);
  profileUrl.searchParams.set('actor', actor);
  const profileResponse = await sourceResponse(profileUrl, fetcher, JSON_TYPES);
  const profile = objectValue(await sourceJson(profileResponse.response, 100_000));
  const did = profile?.did;
  if (!isDid(did) || (isDid(actor) && actor !== did)) throw new SourceError('Bluesky author profile could not be verified');
  const author = supportedText(profile?.displayName, 100) || supportedText(profile?.handle, 253) || actor;
  const entries = new Map<string, NewsCandidate>();
  let cursor = '';
  let uncovered = false;
  for (let page = 0; page < 3; page++) {
    const url = new URL(authorFeed, appview);
    url.searchParams.set('actor', did);
    url.searchParams.set('limit', '50');
    url.searchParams.set('filter', 'posts_with_replies');
    if (cursor) url.searchParams.set('cursor', cursor);
    const { response } = await sourceResponse(url, fetcher, JSON_TYPES);
    const result = objectValue(await sourceJson(response, 1_250_000));
    if (!result || !Array.isArray(result.feed) || result.feed.length > 50) throw new SourceError('Bluesky returned an invalid author feed');
    const next = supportedText(result.cursor, 1_024);
    if (next && cursor === next) throw new SourceError('Bluesky pagination repeated a cursor');
    cursor = next;
    let older = false;
    for (const item of result.feed) {
      const row = objectValue(item);
      const post = objectValue(row?.post);
      const record = objectValue(post?.record);
      const prefix = `at://${did}/app.bsky.feed.post/`;
      if (row?.reason || objectValue(post?.author)?.did !== did || record?.$type !== 'app.bsky.feed.post' ||
          typeof post?.uri !== 'string' || !post.uri.startsWith(prefix)) continue;
      const key = post.uri.slice(prefix.length);
      const body = supportedText(record.text, 3_000);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(key) || !body || !/\p{L}/u.test(body)) continue;
      const publishedMs = publicationTime(record.createdAt);
      const indexedMs = publicationTime(post.indexedAt);
      if (publishedMs === null || (indexedMs !== null && publishedMs > indexedMs)) { uncovered = true; continue; }
      if (publishedMs < window.startMs) older = true;
      if (!isInWindow(publishedMs, window)) continue;
      const url = `https://bsky.app/profile/${did}/post/${key}`;
      const title = `Bluesky post by ${author}`;
      entries.set(url, { url, title, publishedMs, body, author });
    }
    if (!cursor || older) {
      cursor = '';
      break;
    }
  }
  return boundedDiscovery(entries.values(), cursor ? 'The Bluesky author feed page limit was reached.' :
    uncovered ? 'Some written posts had unverifiable publication times.' : undefined);
}

export async function readDiscourse(source: NewsSource, candidate: NewsCandidate, fetcher: typeof fetch): Promise<NewsText | null> {
  const url = articleUrl(source, candidate.url);
  if (!url) return null;
  const endpoint = new URL(`${url.pathname.replace(/\/$/, '')}.json`, url.origin);
  const { response } = await sourceResponse(endpoint, fetcher, JSON_TYPES);
  const topic = objectValue(await sourceJson(response, 1_500_000));
  const posts = objectValue(topic?.post_stream)?.posts;
  if (!Array.isArray(posts) || posts.length > 100) throw new SourceError('Community topic did not expose readable posts');
  const first = posts.map(objectValue).find((post) => post?.post_number === 1 && !post.deleted_at);
  const cooked = supportedText(first?.cooked, 200_000);
  if (!cooked) return null;
  const written = await fragmentContent(cooked);
  if (!written) return null;
  const publishedMs = publicationTime(first?.created_at) ?? candidate.publishedMs;
  const author = supportedText(first?.name, 140) || supportedText(first?.username, 100);
  return { ...written, publishedMs, ...(author ? { author } : {}) };
}
