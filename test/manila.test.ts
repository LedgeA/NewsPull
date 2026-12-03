import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectionWindow, isInWindow, MANILA_REFRESH_CRONS, resolveRefreshWindow, sourceTextExpiryMs,
} from '../src/shared/manila.ts';

const saturday = Date.parse('2026-11-21T15:59:00.000Z');
const sunday = Date.parse('2026-11-21T16:00:00.000Z');

test('includes the Sunday start and exact Saturday cutoff only', () => {
  assert.deepEqual(MANILA_REFRESH_CRONS, ['0 16 * * *', '59 15 * * SAT']);
  const window = collectionWindow(saturday);
  const start = Date.parse('2026-11-14T16:00:00.000Z');
  assert.deepEqual(window, { edition: '2026-11-15', startMs: start, cutoffMs: saturday });
  assert.equal(isInWindow(start - 1, window), false);
  assert.equal(isInWindow(start, window), true);
  assert.equal(isInWindow(saturday, window), true);
  assert.equal(isInWindow(saturday + 1, window), false);
  assert.equal(isInWindow(sunday, window), false);
});

test('keeps a delayed scheduled run in its original edition and starts manual runs now', () => {
  assert.deepEqual(resolveRefreshWindow({ kind: 'scheduled', scheduledMs: saturday }, sunday + 900_000),
    collectionWindow(saturday));
  assert.deepEqual(resolveRefreshWindow({ kind: 'manual' }, sunday), {
    edition: '2026-11-22', startMs: sunday, cutoffMs: sunday,
  });
});

test('expires source text exactly seven elapsed days after retrieval across Manila edition boundaries', () => {
  assert.equal(sourceTextExpiryMs(saturday), Date.parse('2026-11-28T15:59:00.000Z'));
  assert.equal(sourceTextExpiryMs(sunday + 123), Date.parse('2026-11-28T16:00:00.123Z'));
});

test('rejects invalid cutoffs and does not admit invalid publication dates', () => {
  assert.throws(() => collectionWindow(NaN), RangeError);
  assert.throws(() => sourceTextExpiryMs(Infinity), RangeError);
  assert.throws(() => resolveRefreshWindow({ kind: 'scheduled', scheduledMs: sunday }, saturday), RangeError);
  assert.equal(isInWindow(NaN, collectionWindow(saturday)), false);
});
