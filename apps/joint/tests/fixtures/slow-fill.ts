// Fills one function little by little, again and again, under the real supervisor. It runs in its
// own process, so that the test can still speak if that whole process ends.
// Arguments: the function to fill, the other one, how many times, and `busy` to occupy every processor.
import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import type { TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { quick, runStandIns, until } from './host.ts';

const [name, other, fills, load] = process.argv.slice(2) as [string, string, string, string?];
// Written at once: an aborted process loses what is still in its buffers.
const say = (line: string) => { writeSync(1, `${line}\n`); };

const read = Worker.prototype.getHeapStatistics;
Worker.prototype.getHeapStatistics = async function reported() {
  const heap = await read.call(this);
  say(`read ${this.threadId} ${Math.round(heap.used_heap_size / 1_048_576)} ${Date.now()}`);
  return heap;
};
if (load === 'busy') for (let i = availableParallelism(); i > 0; i -= 1) new Worker('for (;;);', { eval: true });

// The limits of production. The checks are slow on purpose: only the memory may restart a function.
const host = await runStandIns({ after: () => undefined } as unknown as TestContext,
  [{ name: 'pages', memoryMb: 448 }, { name: 'remote', memoryMb: 256 }],
  { ...quick, restartDelaysMs: [50], silenceMs: 60_000, startMs: 45_000 });
await host.reach(other, 'serving');
const threadOf = async () => (await (await host.call(other, '/whoami')).json() as { threadId: number }).threadId;
const before = await threadOf();
for (let fill = 1; fill <= Number(fills); fill += 1) {
  await host.reach(name, 'serving');
  say(`fill ${fill}`);
  await host.call(name, '/fill');
  await until(`restart ${fill}`, () => host.supervisor.status()[name]!.restarts === fill, 30_000);
}
await host.reach(name, 'serving');
assert.equal(await threadOf(), before, 'the other function never left its thread');
assert.equal(host.supervisor.status()[other]!.restarts, 0);
for (const line of host.logs) if (line.includes(' MB of memory')) say(line);
process.exit(0);
