import assert from 'node:assert/strict';
import test from 'node:test';
import { readBounded } from '../src/shared/bounded-response.ts';

test('reads a streaming response up to and including the real byte limit', async () => {
  assert.deepEqual(await readBounded(new Response('four'), 4), new TextEncoder().encode('four'));
  await assert.rejects(readBounded(new Response('five!'), 4), { name: 'RangeError' });
  await assert.rejects(readBounded(new Response('five!', { headers: { 'content-length': '2' } }), 4), { name: 'RangeError' });
});

test('an unavailable or truncated body is never a successful read', async () => {
  await assert.rejects(readBounded(new Response(null), 4), TypeError);
  await assert.rejects(readBounded(new Response('ab', { headers: { 'content-length': '4' } }), 4), TypeError);
  await assert.rejects(readBounded(new Response('oops', { status: 429 }), 4), TypeError);
  await assert.rejects(readBounded(new Response('ab', { status: 206, headers: {
    'content-range': 'bytes 0-1/8', 'content-length': '2',
  } }), 4), TypeError);
  assert.deepEqual(await readBounded(new Response('yes', { headers: {
    'content-encoding': 'gzip', 'content-length': '50',
  } }), 4), new TextEncoder().encode('yes'));
});
