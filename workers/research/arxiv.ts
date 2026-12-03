import { SaxesParser } from 'saxes';
import { arxivId, clean, codeLink, doiId, ResearchSourceError, sourceText, TOPICS } from './evidence.ts';
import type { EventEvidence, PaperEvidence } from './evidence.ts';

export const ARXIV_CHANNELS = {
  'arxiv-ai': 'cs.AI', 'arxiv-ml': 'cs.LG', 'arxiv-cv': 'cs.CV',
} as const;
type ArxivChannel = keyof typeof ARXIV_CHANNELS;
const categories = Object.values(ARXIV_CHANNELS);
const arxivNamespace = 'http://arxiv.org/schemas/atom';
const dcNamespace = 'http://purl.org/dc/elements/1.1/';
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface ArxivEntry {
  paper: PaperEvidence;
  updateMs: number;
  event?: EventEvidence;
  doi?: string;
}

function rssDate(value: string | undefined) {
  const parts = value?.trim().match(/^(?:[A-Z][a-z]{2}, )?(\d{1,2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) (GMT|UTC|[+-]\d{4})$/);
  if (!parts) return NaN;
  const [, day, monthName, year, hour, minute, second, zone] = parts;
  const month = months.indexOf(monthName);
  const time = Date.UTC(+year, month, +day, +hour, +minute, +second);
  const offset = zone === 'GMT' || zone === 'UTC' ? 0 : (+zone.slice(1, 3) * 60 + +zone.slice(3)) * (zone[0] === '-' ? -1 : 1);
  if (month < 0 || new Date(time).getUTCDate() !== +day || +hour > 23 || +minute > 59 || +second > 59 ||
      Math.abs(offset) > 14 * 60 || (zone.length === 5 && +zone.slice(3) > 59)) return NaN;
  return time - offset * 60_000;
}

function entry(fields: Record<string, string[]>, category: typeof categories[number]): ArxivEntry | undefined {
  const guid = arxivId(fields.guid?.[0]);
  const link = fields.link?.[0]?.trim();
  const linked = link?.startsWith('https://') ? arxivId(link) : undefined;
  const title = clean(fields.title?.[0], 500);
  const description = fields.description?.[0] ?? '';
  const prefix = /^\s*arXiv:(\S+)\s+Announce Type:\s*(\S+)\s+Abstract:\s*/i.exec(description);
  const abstract = clean(prefix ? description.slice(prefix[0].length) : description, 10_000);
  const announceType = fields.announce_type?.[0]?.trim() ?? prefix?.[2];
  const authors = (fields.creator ?? []).flatMap((name) => name.split(',')).map((name) => clean(name, 160)).filter(Boolean).slice(0, 200);
  const topicCodes = new Set([category, ...(fields.category ?? []).map((name) => name.trim())]);
  const topics = TOPICS.filter((_, index) => topicCodes.has(categories[index]));
  const sourceUrl = guid && `https://arxiv.org/abs/${guid.id}`;
  const updateMs = rssDate(fields.pubDate?.[0]);
  if (!guid || linked?.id !== guid.id || !title || !abstract || !authors.length || !sourceUrl) return undefined;
  const doi = doiId(fields.DOI?.[0]);
  const paper: PaperEvidence = {
    identifiers: [`arxiv:${guid.id}`], title, authors, abstract, topics, sourceName: 'arXiv', sourceUrl,
    readUrl: `https://arxiv.org/pdf/${guid.id}`, codeUrl: codeLink(abstract), revision: guid.version,
  };
  if (doi) paper.identifiers.push(`doi:${doi}`);
  const event: EventEvidence | undefined = announceType === 'new' && guid.version <= 1 && Number.isSafeInteger(updateMs)
    ? { kind: 'announcement', ms: updateMs, latestMs: updateMs, url: sourceUrl } : undefined;
  return { paper, updateMs, event, doi };
}

export async function fetchArxiv(fetcher: typeof fetch, channel: ArxivChannel) {
  const category = ARXIV_CHANNELS[channel];
  const xml = await sourceText(fetcher, `https://rss.arxiv.org/rss/${category}`, 'arXiv RSS', 2_000_000, 'application/rss+xml, text/xml');
  const parser = new SaxesParser({ xmlns: true });
  const entries: ArxivEntry[] = [];
  let depth = 0;
  let inChannel = false;
  let sawChannel = false;
  let fields: Record<string, string[]> | undefined;
  let field: string | undefined;
  let value = '';
  let held = 0;

  parser.on('doctype', () => { throw new Error('Unsupported RSS doctype'); });
  parser.on('opentag', ({ local, uri }) => {
    depth++;
    if (depth > 64 || (depth === 1 && (local !== 'rss' || uri))) throw new Error('Invalid RSS');
    if (depth === 2) {
      inChannel = local === 'channel' && !uri;
      if (inChannel && sawChannel) throw new Error('Duplicate RSS channel');
      sawChannel ||= inChannel;
    }
    if (inChannel && depth === 3 && local === 'item' && !uri) fields = {};
    if (fields && depth === 4 && ((!uri && ['title', 'link', 'guid', 'description', 'pubDate', 'category'].includes(local)) ||
        (uri === arxivNamespace && ['announce_type', 'DOI'].includes(local)) || (uri === dcNamespace && local === 'creator'))) {
      field = local;
      value = '';
    }
  });
  const append = (text: string) => { if (field) value = (value + text).slice(0, 15_000); };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (depth === 4 && fields && field) {
      (fields[field] ??= []).push(value);
      field = undefined;
    }
    if (depth === 3 && fields) {
      const paper = entry(fields, category);
      if (paper && Number.isSafeInteger(paper.updateMs)) entries.push(paper);
      else held++;
      fields = undefined;
    }
    if (depth === 2) inChannel = false;
    depth--;
  });
  try {
    parser.write(xml).close();
    if (!sawChannel) throw new Error('No RSS channel');
  } catch { throw new ResearchSourceError('arXiv did not return a valid category feed'); }
  return { entries, held };
}
