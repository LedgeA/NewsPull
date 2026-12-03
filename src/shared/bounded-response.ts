export async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid response bound');
  if (!response.ok || response.body === null) throw new TypeError('Response has no available body');
  if (response.status === 206 || response.headers.has('content-range')) throw new TypeError('Partial response');
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  const declared = (!encoding || encoding.toLowerCase() === 'identity') && length && /^\d+$/.test(length)
    ? Number(length) : null;
  if (declared !== null && declared > maxBytes) throw new RangeError('Response exceeds the byte limit');

  const reader = response.body.getReader();
  const bytes = new Uint8Array(declared ?? maxBytes);
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (size + next.value.byteLength > maxBytes) throw new RangeError('Response exceeds the byte limit');
      if (size + next.value.byteLength > bytes.length) throw new TypeError('Response length does not match its header');
      bytes.set(next.value, size);
      size += next.value.byteLength;
    }
    if (declared !== null && size !== declared) throw new TypeError('Response length does not match its header');
    return bytes.subarray(0, size);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
