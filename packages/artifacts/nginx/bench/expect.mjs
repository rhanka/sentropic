// One expectation from the command line, for the phases that start and stop containers.
// node expect.mjs answered|served|refused|not-served [path] [seconds]: waits until it holds; not-served must hold all the time.
// answered: the application is reached. served: probe, application and store.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { ask, REFUSAL, same, through } from './lib.mjs';
import { FILES } from './pages.mjs';

const [what, path = '/file/double/ok', seconds = '20'] = process.argv.slice(2);
const live = async () => assert.equal((await ask('/livez', { port: 9092 })).status, 204);
const served = async () => assert.equal((await through(path, FILES['file.txt'])).status, 200);
const refused = async () => same(await ask(path), REFUSAL);
const answered = async () => assert.equal((await ask('/_reader/agent.js')).status, 200);
const start = Date.now(), elapsed = () => (Date.now() - start) / 1000;

if (what === 'not-served') {
  while (elapsed() < +seconds) {
    assert.notEqual(await live().then(served).then(() => 'served', () => 'not served'), 'served');
    await sleep(500);
  }
  const answer = await ask(path);
  console.log(`probe ${(await ask('/livez', { port: 9092 })).status || 'closed'}, file ${answer.status || 'closed'}`);
} else {
  for (;;) {
    const failure = await { answered, refused, served: () => live().then(served) }[what]().then(() => undefined, (e) => e);
    if (!failure) break;
    if (elapsed() > +seconds) throw failure;
    await sleep(500);
  }
  console.log(`${what} after ${elapsed().toFixed(1)} s`);
}
