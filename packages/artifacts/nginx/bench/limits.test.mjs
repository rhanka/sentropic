// The CPU limit of the pod: the files of a large page, asked at once like a browser does over HTTP/2. run.sh repeats it for several limits.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask } from './lib.mjs';
import { FILES } from './pages.mjs';

for (const round of ['new connections to the store', 'some connections kept']) {
  test(`120 files of 50 kB asked at once, ${round}: all are served`, async (t) => {
    const start = performance.now(), ends = [];
    const got = await Promise.all(Array.from({ length: 120 }, () => ask('/file/asset.js').finally(() => ends.push(performance.now() - start))));
    t.diagnostic(`half of the files after ${ends[59].toFixed()} ms, all after ${ends[119].toFixed()} ms`);
    assert.ok(got.every((file) => file.status === 200 && file.body === FILES['asset.js']), String(got.map((file) => file.status)));
  });
}
