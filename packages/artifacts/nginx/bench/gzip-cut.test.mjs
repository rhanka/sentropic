import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { ask } from './lib.mjs';

test('a cut source cannot finish a gzip representation', async () => {
  const got = await ask('/file/double/cut.html', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(got.status, 200);
  assert.ok(got.lines.includes('content-encoding: gzip'));
  assert.equal(got.complete, false);
  assert.throws(() => gunzipSync(Buffer.from(got.body, 'latin1')));
});
