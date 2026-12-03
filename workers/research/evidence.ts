import { readBounded } from '../../src/shared/bounded-response.ts';

export const TOPICS = ['AI', 'Machine Learning', 'Computer Vision'] as const;
export type Topic = typeof TOPICS[number];
export type EventKind = 'announcement' | 'acceptance' | 'publication';
export type Identifier = `arxiv:${string}` | `doi:${string}` | `openreview:${string}`;

export interface PaperEvidence {
  identifiers: Identifier[];
  title: string;
  authors: string[];
  abstract: string;
  topics: Topic[];
  sourceName: string;
  sourceUrl: string;
  readUrl: string;
  codeUrl?: string;
  venue?: string;
  revision?: number;
}

export interface EventEvidence {
  kind: EventKind;
  ms: number;
  latestMs: number;
  date?: string;
  url: string;
}

export class ResearchSourceError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export async function sourceText(fetcher: typeof fetch, url: string | URL, name: string, maxBytes: number, accept: string) {
  let response: Response;
  try {
    response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { accept } });
  } catch { throw new ResearchSourceError(`${name} request failed`); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ResearchSourceError(`${name} returned HTTP ${response.status}`, response.status);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(await readBounded(response, maxBytes));
  } catch { throw new ResearchSourceError(`${name} response was incomplete, oversized, or invalid`); }
}

export async function sourceJson(fetcher: typeof fetch, url: string | URL, name: string, maxBytes: number): Promise<unknown> {
  const body = await sourceText(fetcher, url, name, maxBytes, 'application/json');
  try { return JSON.parse(body) as unknown; }
  catch { throw new ResearchSourceError(`${name} did not return valid JSON`); }
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function clean(value: unknown, limit: number) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
}

export function arxivId(value: unknown) {
  const match = clean(value, 160).match(/^(?:(?:oai:arxiv\.org:|arxiv:)|https:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)?((?:\d{4}\.\d{4,5})|(?:[a-z][a-z0-9.-]*\/\d{7}))(?:v([1-9]\d{0,3}))?(?:\.pdf)?$/i);
  if (match) return { id: match[1].toLowerCase(), version: Number(match[2] ?? 0) };
  return undefined;
}

export function doiId(value: unknown) {
  const doi = clean(value, 255).replace(/^(?:https:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '').toLowerCase();
  return /^10\.\d{4,9}\/[\x21-\x7e]+$/.test(doi) && !/[?#"<>\\]/.test(doi) &&
    !doi.split('/').some((part) => part === '.' || part === '..') ? doi : undefined;
}

export function doiPath(doi: string) { return doi.split('/').map(encodeURIComponent).join('/'); }

export function codeLink(abstract: string, ...official: unknown[]) {
  const announced = /(?:code|data|repository)\s*(?:(?:is|are)\s+)?(?:publicly\s+)?(?:available|released)\s+(?:at|from)\s+(https:\/\/[^\s<>]+)/i.exec(abstract)?.[1];
  for (const value of [...official, announced]) {
    try {
      const url = new URL(clean(value, 500).replace(/[.,;!)\]}]+$/, ''));
      if (url.protocol !== 'https:' || url.username || url.password) continue;
      if ((['github.com', 'gitlab.com', 'codeberg.org'].includes(url.host) && /^\/[\w.-]+\/[\w.-]+(?:\/|$)/.test(url.pathname)) ||
          (url.host === 'huggingface.co' && /^\/datasets\/[\w.-]+\/[\w.-]+(?:\/|$)/.test(url.pathname)) ||
          (url.host === 'zenodo.org' && /^\/records?\/\d+\/?$/.test(url.pathname))) {
        url.search = '';
        url.hash = '';
        return url.href;
      }
    } catch { /* An absent or malformed artifact link is optional. */ }
  }
  return undefined;
}
