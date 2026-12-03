import { isInWindow } from '../src/shared/manila.ts';
import type { CollectionWindow } from '../src/shared/manila.ts';
import { getBlogArticle, getBlogFeed, SourceError } from './cloudflare-blog.ts';
import { discoverFeed } from './sources/feed.ts';
import { sourceResponse, XML_TYPES } from './sources/network.ts';
import { discoverIndex, readArticle } from './sources/pages.ts';
import { discoverBluesky, discoverGitHub, readDiscourse } from './sources/platforms.ts';
import { researchReferences } from './sources/references.ts';
import { articleUrl, boundedDiscovery, MAX_WRITTEN_LENGTH, sourceIsApproved } from './sources/policy.ts';
import type { NewsCandidate, NewsDiscovery, NewsSource, NewsText } from './sources/policy.ts';

export { INITIAL_NEWS_SOURCES, parseAddedSource } from './sources/policy.ts';
export type { NewsCandidate, NewsDiscovery, NewsPublicationRange, NewsSource, NewsText } from './sources/policy.ts';

export async function discoverNews(source: NewsSource, window: CollectionWindow, fetcher: typeof fetch = fetch): Promise<NewsDiscovery> {
  if (!sourceIsApproved(source)) throw new SourceError('Source URL or type is not approved');
  switch (source.kind) {
    case 'cloudflare-blog': {
      const entries = await getBlogFeed(async (url) => {
        if (String(url) !== source.url) throw new SourceError('Cloudflare Blog feed route changed');
        return (await sourceResponse(new URL(source.url), fetcher, XML_TYPES)).response;
      });
      return boundedDiscovery(entries.filter(({ publishedMs }) => isInWindow(publishedMs, window)));
    }
    case 'standup-transcripts':
      return { entries: [], state: 'held', detail: 'The publisher does not expose the first release time of its written transcripts. Flightcast archiving terms remain unverified.' };
    case 'ai-engineer-transcripts':
      return { entries: [], state: 'held', detail: 'The public catalog does not give first release times for individual transcripts.' };
    case 'github': return discoverGitHub(source, window, fetcher);
    case 'bluesky': return discoverBluesky(source, window, fetcher);
    case 'anthropic-index':
    case 'karpathy-index': return discoverIndex(source, window, fetcher);
    default: return discoverFeed(source, window, fetcher);
  }
}

export async function readNews(source: NewsSource, candidate: NewsCandidate, fetcher: typeof fetch = fetch): Promise<NewsText | null> {
  if (!sourceIsApproved(source)) throw new SourceError('Source URL or type is not approved');
  if (candidate.body && ['github', 'bluesky', 'medium-rss', 'karpathy-atom', 'karpathy-rss'].includes(source.kind)) {
    const body = candidate.body.trim();
    if (!body || body.length > MAX_WRITTEN_LENGTH) return null;
    const references = researchReferences(body, candidate.researchReferences);
    return { body, publishedMs: candidate.publishedMs, ...(references.length ? { researchReferences: references } : {}),
      ...(candidate.author ? { author: candidate.author } : {}) };
  }
  switch (source.kind) {
    case 'cloudflare-blog': {
      const url = articleUrl(source, candidate.url);
      if (!url) return null;
      let finalUrl = url.href;
      const body = await getBlogArticle(url.href, async (destination, options) => {
        const allowed = articleUrl(source, String(destination));
        if (!allowed) throw new SourceError('Article redirect is outside the approved route');
        finalUrl = allowed.href;
        return fetcher(allowed.href, options);
      });
      if (body.length > MAX_WRITTEN_LENGTH) return null;
      const references = researchReferences(body);
      return { body, publishedMs: candidate.publishedMs, ...(references.length ? { researchReferences: references } : {}),
        ...(finalUrl !== candidate.url ? { url: finalUrl } : {}) };
    }
    case 'discourse': return readDiscourse(source, candidate, fetcher);
    case 'github':
    case 'bluesky':
    case 'medium-rss':
    case 'standup-transcripts':
    case 'ai-engineer-transcripts': return null;
    default: return readArticle(source, candidate, fetcher);
  }
}
