import { readBounded } from '../../src/shared/bounded-response.ts';
import { SourceError } from '../cloudflare-blog.ts';

const redirects = new Set([301, 302, 303, 307, 308]);
export const XML_TYPES = ['application/rss+xml', 'application/atom+xml', 'application/xml', 'text/xml'];
export const HTML_TYPES = ['text/html', 'application/xhtml+xml'];
export const JSON_TYPES = ['application/json', 'application/vnd.github+json'];

export class PublisherChallenge extends SourceError {
  constructor(status: number) {
    super(`Publisher requires a browser challenge (HTTP ${status}).`);
  }
}

export async function sourceResponse(
  url: URL, fetcher: typeof fetch, mediaTypes: string[], allowRedirect?: (href: string, base: string) => URL | null,
) {
  const signal = AbortSignal.timeout(12_000);
  for (let hop = 0; hop <= 3; hop++) {
    let response: Response;
    try {
      response = await fetcher(url.href, {
        redirect: 'manual', signal, headers: {
          accept: mediaTypes.join(', '),
          ...(url.hostname === 'api.github.com' ? { 'user-agent': 'NewsPull', 'x-github-api-version': '2026-03-10' } : {}),
        },
      });
    } catch { throw new SourceError('Publisher request failed'); }
    if (response.headers.get('cf-mitigated') === 'challenge') {
      await response.body?.cancel().catch(() => {});
      throw new PublisherChallenge(response.status);
    }
    if (redirects.has(response.status)) {
      const location = response.headers.get('location');
      const next = location && allowRedirect?.(location, url.href);
      await response.body?.cancel().catch(() => {});
      if (!next || hop === 3) throw new SourceError('Publisher redirected outside the approved route or exceeded the redirect limit');
      url = next;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new SourceError(`Publisher returned HTTP ${response.status}`);
    }
    const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (!type || !mediaTypes.includes(type)) {
      await response.body?.cancel().catch(() => {});
      throw new SourceError('Publisher returned an unexpected response type');
    }
    return { response, url };
  }
  throw new SourceError('Publisher redirect limit exceeded');
}

export async function sourceBytes(response: Response, limit: number) {
  try { return await readBounded(response, limit); }
  catch (error) {
    await response.body?.cancel().catch(() => {});
    if (error instanceof RangeError) throw new SourceError('Publisher response exceeded the byte limit');
    throw new SourceError('Publisher response was incomplete');
  }
}

export async function sourceText(response: Response, limit: number) {
  const bytes = await sourceBytes(response, limit);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new SourceError('Publisher response was not valid UTF-8'); }
}

export async function sourceJson(response: Response, limit = 1_100_000): Promise<unknown> {
  const text = await sourceText(response, limit);
  try { return JSON.parse(text); }
  catch { throw new SourceError('Publisher returned malformed JSON'); }
}

export function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
