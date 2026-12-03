import { arxivId, doiId, doiPath } from '../research/evidence.ts';
import { publicHttps } from './policy.ts';

export const MAX_RESEARCH_REFERENCES = 15;

export function canonicalResearchReference(raw: string): string | null {
  const value = raw.trim();
  if (value.length > 500) return null;
  if (/^arxiv:/i.test(value)) {
    const id = arxivId(value.replace(/:\s+/, ':'))?.id;
    return id ? `https://arxiv.org/abs/${id}` : null;
  }
  if (/^doi:/i.test(value)) {
    const doi = doiId(value);
    return doi ? `https://doi.org/${doiPath(doi)}` : null;
  }
  const url = publicHttps(value.replace(/^http:\/\//i, 'https://').replace(/^\/\//, 'https://'));
  if (!url) return null;
  if (['arxiv.org', 'www.arxiv.org'].includes(url.hostname)) {
    const id = arxivId(`https://arxiv.org${url.pathname}`)?.id;
    return id ? `https://arxiv.org/abs/${id}` : null;
  }
  if (['doi.org', 'dx.doi.org'].includes(url.hostname)) {
    try {
      const doi = doiId(decodeURIComponent(url.pathname.slice(1)));
      return doi ? `https://doi.org/${doiPath(doi)}` : null;
    } catch { return null; }
  }
  if (url.hostname === 'openreview.net' && url.pathname === '/forum') {
    const id = url.searchParams.get('id');
    if (id && /^[a-zA-Z0-9_-]{8,32}$/.test(id)) return `https://openreview.net/forum?id=${id}`;
  }
  return null;
}

export function researchReferences(body: string, anchors: Iterable<string> = []) {
  const results = new Set<string>();
  for (const anchor of anchors) {
    const value = canonicalResearchReference(anchor);
    if (value) results.add(value);
    if (results.size === MAX_RESEARCH_REFERENCES) return [...results];
  }
  const references = /\b(?:(?:arxiv|doi):\s*|https?:\/\/(?:www\.)?(?:arxiv\.org|openreview\.net|(?:dx\.)?doi\.org)\/)[^\s<>"']+/gi;
  for (const match of body.matchAll(references)) {
    const value = canonicalResearchReference(match[0].replace(/[.,;!)\]}]+$/, ''));
    if (value) results.add(value);
    if (results.size === MAX_RESEARCH_REFERENCES) break;
  }
  return [...results];
}
