import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

test('a thread starts from a .ts file, imports another .ts file and gets its own environment', async () => {
  process.env.TYPED_PROBE = 'main';
  const worker = new Worker(new URL('./fixtures/typed-thread.ts', import.meta.url), {
    workerData: { value: 21 }, env: { TYPED_PROBE: 'thread' },
  });
  const exited = once(worker, 'exit');
  const [reply] = await once(worker, 'message');
  assert.deepEqual(reply, { doubled: 42, inherited: 'thread' });
  assert.equal(process.env.TYPED_PROBE, 'main');
  const [code] = await exited;
  assert.equal(code, 0);
});

test('the runtime is Node 26', () => assert.match(process.version, /^v26\./u));
