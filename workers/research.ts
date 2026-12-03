import { isInWindow } from '../src/shared/manila.ts';
import type { CollectionWindow } from '../src/shared/manila.ts';
import type { Database } from './platform.ts';
import { ARXIV_CHANNELS, fetchArxiv } from './research/arxiv.ts';
import { ResearchSourceError } from './research/evidence.ts';
import type { PaperEvidence } from './research/evidence.ts';
import { fetchOpenReviewPage, openReviewVenue } from './research/openreview.ts';
import { fetchPublication } from './research/publication.ts';
import { persistObservations } from './research/store.ts';
import type { Observation } from './research/store.ts';

export { readResearch } from './research/store.ts';
export type { ResearchPaper } from './research/store.ts';

export const RESEARCH_CHANNELS: readonly string[] = [...Object.keys(ARXIV_CHANNELS), 'openreview-iclr'];

interface ResearchRefresh {
  state: 'ok' | 'partial' | 'held';
  detail?: string;
}

async function verifyPublications(fetcher: typeof fetch, papers: PaperEvidence[], window: CollectionWindow) {
  const byDoi = new Map<string, PaperEvidence>();
  for (const paper of papers) {
    const doi = paper.identifiers.find((id) => id.startsWith('doi:'))?.slice(4);
    if (doi && !byDoi.has(doi)) byDoi.set(doi, paper);
  }
  const limit = 4;
  let held = Math.max(0, byDoi.size - limit);
  const observations: Observation[] = [];
  for (const [doi, paper] of [...byDoi].slice(0, limit)) {
    try {
      const result = await fetchPublication(fetcher, doi);
      if (!result) { held++; continue; }
      const { event } = result;
      if (event.ms > window.cutoffMs) continue;
      const edition = isInWindow(event.ms, window) && isInWindow(event.latestMs, window) ? window.edition : undefined;
      if (!edition && event.latestMs >= window.startMs) held++;
      if (event.latestMs <= window.cutoffMs) {
        observations.push({ paper: { ...paper, sourceName: 'Publisher DOI', sourceUrl: result.sourceUrl,
          venue: result.venue ?? paper.venue }, event, edition, observedMs: window.cutoffMs });
      }
    } catch (error) {
      if (!(error instanceof ResearchSourceError)) throw error;
      held++;
    }
  }
  return { observations, held };
}

async function arxivRefresh(db: Database, channel: keyof typeof ARXIV_CHANNELS, window: CollectionWindow, fetcher: typeof fetch): Promise<ResearchRefresh> {
  const { entries, held } = await fetchArxiv(fetcher, channel);
  const candidates = entries.filter((entry) => isInWindow(entry.updateMs, window));
  const observations: Observation[] = candidates.map(({ paper, event, updateMs }) => ({ paper, event,
    edition: event ? window.edition : undefined, observedMs: updateMs }));
  const publication = await verifyPublications(fetcher, candidates.map(({ paper }) => paper), window);
  const skipped = await persistObservations(db, [...observations, ...publication.observations]);
  return held || publication.held || skipped ? { state: 'partial',
    detail: `arXiv held ${held + skipped} incomplete papers and ${publication.held} unverified or out-of-boundary publication dates` }
    : { state: 'ok' };
}

async function iclrRefresh(db: Database, window: CollectionWindow, fetcher: typeof fetch): Promise<ResearchRefresh> {
  const venue = openReviewVenue(window.edition);
  if (!venue) return { state: 'held', detail: 'No approved OpenReview ICLR venue for this edition' };
  await db.prepare('INSERT INTO research_iclr_scans (edition, venue) VALUES (?1, ?2) ON CONFLICT DO NOTHING').bind(window.edition, venue).run();
  const scan = await db.prepare('SELECT after_id FROM research_iclr_scans WHERE edition = ?1 AND venue = ?2')
    .bind(window.edition, venue).first<{ after_id: string | null }>();
  let cursor = scan?.after_id ?? null;
  let held = 0;
  const papers: PaperEvidence[] = [];
  for (let pageNumber = 0; pageNumber < 3; pageNumber++) {
    // Recheck the head for new or newly public decisions between refreshes while
    // retaining the saved position in a large batch.
    const recheckingHead = pageNumber === 0 && cursor !== null;
    let page;
    try { page = await fetchOpenReviewPage(fetcher, venue, recheckingHead ? null : cursor, window.startMs); }
    catch (error) {
      if (!(error instanceof ResearchSourceError)) throw error;
      return { state: pageNumber ? 'partial' : 'held', detail: error.status === 403
        ? 'OpenReview ICLR public access returned HTTP 403. Supported access needs verification.' : error.message };
    }
    const eligible = page.entries.filter(({ event }) => isInWindow(event.ms, window));
    papers.push(...eligible.map(({ paper }) => paper));
    held += page.held + await persistObservations(db, eligible.map(({ paper, event }) => ({ paper, event,
      edition: window.edition, observedMs: event.ms })));
    if (recheckingHead && page.next !== null) continue;
    await db.prepare('UPDATE research_iclr_scans SET after_id = ?1 WHERE edition = ?2 AND venue = ?3 AND after_id IS NOT DISTINCT FROM ?4')
      .bind(page.next, window.edition, venue, cursor).run();
    cursor = page.next;
    if (cursor === null) break;
  }
  const publication = await verifyPublications(fetcher, papers, window);
  held += publication.held + await persistObservations(db, publication.observations);
  if (cursor !== null) return { state: 'partial', detail: 'OpenReview ICLR page limit reached. Remaining pages can be checked at another refresh in this edition.' };
  if (held) return { state: 'partial', detail: `OpenReview ICLR held ${held} entries with incomplete public evidence` };
  return { state: 'ok' };
}

export async function refreshResearch(db: Database, channel: string, window: CollectionWindow, fetcher: typeof fetch = fetch): Promise<ResearchRefresh> {
  try {
    if (channel === 'openreview-iclr') return await iclrRefresh(db, window, fetcher);
    if (Object.hasOwn(ARXIV_CHANNELS, channel)) return await arxivRefresh(db, channel as keyof typeof ARXIV_CHANNELS, window, fetcher);
    return { state: 'held', detail: 'Unknown research channel' };
  } catch (error) {
    if (error instanceof ResearchSourceError) return { state: 'held', detail: error.message };
    throw error;
  }
}
