import { clean, doiId, doiPath, record, sourceJson } from './evidence.ts';
import type { EventEvidence } from './evidence.ts';

const hour = 3_600_000;
const publishedTypes = new Set(['journal-article', 'proceedings-article', 'book-chapter']);

function dateParts(value: unknown) {
  const parts = record(value)?.['date-parts'];
  if (!Array.isArray(parts) || !Array.isArray(parts[0])) return undefined;
  const [year, month = 1, day = 1] = parts[0];
  if (!Number.isInteger(year) || year < 1900 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12 ||
      !Number.isInteger(day) || day < 1 || day > 31) return undefined;
  const start = Date.UTC(year, month - 1, day);
  if (new Date(start).getUTCDate() !== day) return undefined;
  return { start, precise: parts[0].length === 3 };
}

export async function fetchPublication(fetcher: typeof fetch, doi: string) {
  const url = `https://api.crossref.org/works/${doiPath(doi)}`;
  const result = record(await sourceJson(fetcher, url, 'Crossref DOI metadata', 100_000));
  const metadata = record(result?.message);
  if (!metadata || doiId(metadata.DOI) !== doi || !publishedTypes.has(clean(metadata.type, 80))) return undefined;
  const dates = [metadata['published-online'], metadata['published-print'], metadata.published]
    .map(dateParts).filter((date) => date !== undefined).sort((a, b) => a.start - b.start || Number(a.precise) - Number(b.precise));
  const date = dates[0];
  if (!date?.precise) return undefined;
  const venue = Array.isArray(metadata['container-title']) ? clean(metadata['container-title'][0], 300) : '';
  // Crossref supplies the publisher's civil date without a timezone. Allow the full
  // day across UTC offsets before using it as a qualifying event in Manila.
  const event: EventEvidence = {
    kind: 'publication', ms: date.start - 14 * hour, latestMs: date.start + 36 * hour - 1,
    date: new Date(date.start).toISOString().slice(0, 10), url,
  };
  return { event, venue: venue || undefined, sourceUrl: `https://doi.org/${doiPath(doi)}` };
}
