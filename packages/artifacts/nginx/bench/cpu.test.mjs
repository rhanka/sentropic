import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { ask } from './lib.mjs';
import { SCRIPTS } from './pages.mjs';

test('CPU sample sends complete gzipped pages through nginx at 200m', async () => {
  const count = Number(process.env.COUNT);
  const start = performance.now();
  const answers = await Promise.all(Array.from({ length: count }, () =>
    ask('/file/double/cpu.html', { headers: { 'Accept-Encoding': 'gzip' } })));
  const elapsed = performance.now() - start;
  for (const { body, complete, status, lines } of answers) {
    assert.equal(status, 200);
    assert.ok(complete && lines.includes('content-encoding: gzip'));
    const plain = gunzipSync(Buffer.from(body, 'latin1'));
    assert.ok(plain.includes(SCRIPTS) && plain.length > 2_000_000);
    console.log(`MEASURE page source ${plain.length - SCRIPTS.length} bytes, gzip ${body.length} bytes`);
  }
  console.log(`MEASURE ${count} concurrent pages at 200m, visitor batch elapsed ${elapsed.toFixed(1)} ms`);
});
