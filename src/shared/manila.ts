export const MANILA_REFRESH_CRONS = ['0 16 * * *', '59 15 * * SAT'] as const;

export interface CollectionWindow {
  edition: string;
  startMs: number;
  cutoffMs: number;
}

export type RefreshTrigger = { kind: 'scheduled'; scheduledMs: number } | { kind: 'manual' };

const dayMs = 86_400_000;
const calendar = new Intl.DateTimeFormat('en', {
  timeZone: 'Asia/Manila', calendar: 'iso8601', numberingSystem: 'latn',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function assertInstant(ms: number): void {
  if (!Number.isSafeInteger(ms) || ms < -2_208_988_800_000 || ms >= 253_402_300_800_000) {
    throw new RangeError('Expected a Unix millisecond instant in years 1900 through 9999');
  }
}

function localFields(ms: number) {
  const parts = Object.fromEntries(calendar.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return { year: parts.year, month: parts.month, day: parts.day,
    hour: parts.hour, minute: parts.minute, second: parts.second };
}

// Use UTC arithmetic on calendar fields, not on an elapsed duration in Manila.
function localSunday(instantMs: number): number {
  const { year, month, day } = localFields(instantMs);
  const fieldsAsUtc = Date.UTC(year, month - 1, day);
  return fieldsAsUtc - new Date(fieldsAsUtc).getUTCDay() * dayMs;
}

function manilaMidnight(fieldsAsUtc: number): number {
  let candidate = fieldsAsUtc;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { year, month, day, hour, minute, second } = localFields(candidate);
    const difference = fieldsAsUtc - Date.UTC(year, month - 1, day, hour, minute, second);
    if (difference === 0) return candidate;
    candidate += difference;
  }
  throw new RangeError('Could not resolve the Manila calendar boundary');
}

export function collectionWindow(cutoffMs: number): CollectionWindow {
  assertInstant(cutoffMs);
  const sunday = localSunday(cutoffMs);
  return { edition: new Date(sunday).toISOString().slice(0, 10), startMs: manilaMidnight(sunday), cutoffMs };
}

export function resolveRefreshWindow(trigger: RefreshTrigger, startedAtMs: number): CollectionWindow {
  assertInstant(startedAtMs);
  if (trigger.kind === 'manual') return collectionWindow(startedAtMs);
  if (trigger.scheduledMs > startedAtMs) throw new RangeError('Scheduled cutoff is after the actual start');
  return collectionWindow(trigger.scheduledMs);
}

export function isInWindow(publishedAtMs: number, window: CollectionWindow): boolean {
  return Number.isSafeInteger(publishedAtMs) && publishedAtMs >= window.startMs && publishedAtMs <= window.cutoffMs;
}

export function sourceTextExpiryMs(firstCollectedAtMs: number): number {
  assertInstant(firstCollectedAtMs);
  return firstCollectedAtMs + 7 * dayMs;
}
