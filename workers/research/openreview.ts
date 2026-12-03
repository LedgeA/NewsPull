import { arxivId, clean, codeLink, doiId, record, ResearchSourceError, sourceJson, TOPICS } from './evidence.ts';
import type { EventEvidence, PaperEvidence } from './evidence.ts';

const pageSize = 50;
const venueIds: Readonly<Record<string, string>> = {
  '2026': 'ICLR.cc/2026/Conference',
  '2027': 'ICLR.cc/2027/Conference',
};

function value(content: unknown, field: string) { return record(record(content)?.[field])?.value; }
function strings(values: unknown) {
  return Array.isArray(values) ? values.filter((item): item is string => typeof item === 'string') : [];
}
function noteId(id: unknown): id is string { return typeof id === 'string' && /^[a-zA-Z0-9_-]{8,32}$/.test(id); }

function paperPdf(pdf: unknown, id: string) {
  try {
    const url = new URL(clean(pdf, 400), 'https://openreview.net');
    if (url.origin !== 'https://openreview.net' || url.username || url.password || url.hash) return undefined;
    const byId = url.pathname === '/pdf' && url.search === `?id=${id}`;
    if (byId || (!url.search && /^\/pdf\/[a-f0-9]{20,128}\.pdf$/i.test(url.pathname))) return url.href;
  } catch { /* Don't expose an invalid download URL. */ }
  return undefined;
}

function decisionFor(note: Record<string, unknown>, venue: string) {
  const replies = record(note.details)?.directReplies;
  if (!Array.isArray(replies)) return undefined;
  const prefix = `${venue}/Submission${note.number}/-/`;
  const decisions = replies.map(record).filter((reply) => reply && noteId(reply.id) && reply.domain === venue &&
    reply.forum === note.id && reply.replyto === note.id && reply.ddate == null &&
    strings(reply.readers).includes('everyone') && !strings(reply.nonreaders).length &&
    strings(reply.signatures).some((signature) => signature === `${venue}/Program_Chairs` || signature === venue) &&
    strings(reply.invitations).some((invitation) => [prefix, `${venue}/-/`].some((base) =>
      invitation === `${base}Decision` || invitation === `${base}Official_Decision`)));
  // An official rejection or conflicting decisions require review. The venue ID
  // confirms acceptance, and the public decision supplies its own dated evidence.
  if (decisions.length !== 1) return undefined;
  const decision = decisions[0]!;
  if (!/^accept(?:ed)?(?:$|[ :(-])/i.test(clean(value(decision.content, 'decision'), 100))) return false;
  if (typeof decision.odate !== 'number' || typeof decision.tcdate !== 'number' ||
      !Number.isSafeInteger(decision.odate) || !Number.isSafeInteger(decision.tcdate) ||
      decision.tcdate <= 0 || decision.odate < decision.tcdate) return undefined;
  return { id: decision.id as string, date: decision.odate };
}

function entry(note: Record<string, unknown>, venue: string): { paper: PaperEvidence; event: EventEvidence } | 'held' | undefined {
  const id = note.id;
  if (!noteId(id) || id !== note.forum || note.domain !== venue || value(note.content, 'venueid') !== venue ||
      note.ddate != null || !strings(note.readers).includes('everyone') || strings(note.nonreaders).length) return undefined;
  const decision = decisionFor(note, venue);
  if (decision === false) return undefined;
  const title = clean(value(note.content, 'title'), 500);
  const abstract = clean(value(note.content, 'abstract'), 10_000);
  const authors = strings(value(note.content, 'authors')).map((name) => clean(name, 160)).filter(Boolean).slice(0, 200);
  const sourceUrl = `https://openreview.net/forum?id=${id}`;
  const readUrl = paperPdf(value(note.content, 'pdf'), id);
  const arxiv = arxivId(value(note.content, 'arxiv_id')) ?? arxivId(value(note.content, 'arxiv'));
  const doi = doiId(value(note.content, 'doi'));
  if (!decision || !title || !abstract || !authors.length || (!readUrl && !arxiv)) return 'held';
  const topicText = `${title} ${abstract} ${strings(value(note.content, 'keywords')).join(' ')}`;
  const topics = TOPICS.filter((topic) => topic === 'Machine Learning' ||
    (topic === 'AI' && /\b(?:artificial intelligence|LLMs?|VLMs?|large language models?|agents?|generative ai|foundation models?|transformers?)\b/i.test(topicText)) ||
    (topic === 'Computer Vision' && /\b(?:computer vision|image|images|vision-language|visual recognition|object detection|segmentation|video)\b/i.test(topicText)));
  const paper: PaperEvidence = {
    identifiers: [`openreview:${id}`], title, authors, abstract, topics, sourceName: 'OpenReview', sourceUrl,
    readUrl: readUrl ?? `https://arxiv.org/pdf/${arxiv!.id}`, venue: `ICLR ${venue.split('/')[1]}`,
    codeUrl: codeLink(abstract, value(note.content, 'code'), value(note.content, 'data')),
    revision: typeof note.tmdate === 'number' && Number.isSafeInteger(note.tmdate) ? note.tmdate : undefined,
  };
  if (arxiv) paper.identifiers.push(`arxiv:${arxiv.id}`);
  if (doi) paper.identifiers.push(`doi:${doi}`);
  return { paper, event: {
    kind: 'acceptance', ms: decision.date, latestMs: decision.date, url: `${sourceUrl}&noteId=${decision.id}`,
  } };
}

export function openReviewVenue(edition: string) { return venueIds[edition.slice(0, 4)]; }

export async function fetchOpenReviewPage(fetcher: typeof fetch, venue: string, after: string | null, startMs: number) {
  const url = new URL('https://api2.openreview.net/notes');
  url.search = new URLSearchParams({ 'content.venueid': venue, details: 'directReplies', sort: 'tmdate:desc', limit: String(pageSize) }).toString();
  if (after) url.searchParams.set('after', after);
  const result = record(await sourceJson(fetcher, url, 'OpenReview ICLR', 1_500_000));
  const notes = result?.notes;
  if (!Array.isArray(notes) || notes.length > pageSize) throw new ResearchSourceError('OpenReview returned an invalid notes page');
  const entries = [];
  let held = 0;
  for (const item of notes) {
    const note = record(item);
    if (!note) throw new ResearchSourceError('OpenReview returned an invalid note');
    const observed = entry(note, venue);
    if (observed === 'held') {
      if (typeof note.tmdate !== 'number' || note.tmdate >= startMs) held++;
    } else if (observed) entries.push(observed);
  }
  const last = record(notes.at(-1));
  const next = notes.length === pageSize ? last?.id : null;
  if (next !== null && (!noteId(next) || next === after)) throw new ResearchSourceError('OpenReview pagination did not advance');
  return { entries, held, next };
}
