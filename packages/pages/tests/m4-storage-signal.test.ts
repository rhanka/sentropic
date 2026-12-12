import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storageSignal } from '../server/app.ts';

// M6 — end-to-end cancellation reaches storage: the fetch the S3 clients share
// carries a signal that follows the work it serves instead of a fixed deadline
// that replaces it. Both properties matter and neither may be traded for the
// other: a cancelled attempt stops at once, an unattended one still stops.

test('cancels a storage operation at once when the work that owns it aborts', async () => {
  const caller = new AbortController();
  const signal = storageSignal(caller.signal, 60_000);
  assert.equal(signal.aborted, false, 'storage must start un-aborted');
  caller.abort(new Error('request cancelled'));
  assert.equal(signal.aborted, true, 'the caller abort must reach the storage fetch');
  assert.equal((signal.reason as Error).message, 'request cancelled',
    'the storage fetch must see the reason the work was cancelled with');
});

test('still enforces the storage deadline for work nobody cancels', async () => {
  const signal = storageSignal(undefined, 40);
  assert.equal(signal.aborted, false);
  const keepAlive = setTimeout(() => undefined, 200);
  while (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 5));
  clearTimeout(keepAlive);
  assert.equal(signal.aborted, true, 'an unattended storage operation must stop at the deadline');
});

test('leaves a null caller signal to the deadline alone', () => {
  // A fetch init may carry an explicit null signal; it must not be composed.
  const signal = storageSignal(null, 60_000);
  assert.equal(signal.aborted, false);
});
