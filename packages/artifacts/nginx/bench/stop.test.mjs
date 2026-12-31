// T10, seen by visitors while run.sh stops nginx: an 8 s transfer ends whole, a 60 s one is cut after 25 s, a new one is not accepted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ask } from './lib.mjs';

const timed = async (path) => { const got = await ask(path); return { ...got, at: Date.now() }; };

test('T10 stop', async (t) => {
  const short = timed('/file/double/drip-8'), long = timed('/file/double/drip-60');
  await sleep(2000);
  fs.writeFileSync('/state/started', '');
  while (!fs.existsSync('/state/stopping')) await sleep(50);
  const stop = Date.now(), after = (got) => (got.at - stop) / 1000;
  await sleep(1500);
  const fresh = await ask('/file/double/ok');
  const [first, second] = [await short, await long];
  t.diagnostic(`new request: ${fresh.error ?? fresh.status}`);
  t.diagnostic(`8 s transfer: ${first.body.length} bytes, ended ${after(first)} s after the stop`);
  t.diagnostic(`60 s transfer: ${second.body.length} bytes, ${second.error} ${after(second)} s after the stop`);
  assert.equal(fresh.error, 'ECONNREFUSED');
  assert.deepEqual([first.status, first.body.length, first.complete], [200, 8 * 4 * 32_768, true]);
  assert.ok(second.status === 200 && !second.complete && after(second) > 23 && after(second) < 28);
});
