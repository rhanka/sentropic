import assert from 'node:assert/strict';
import { findPackageJSON, registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { ChatMessage } from '../src/ui/ds/contract.ts';
import type { Speaking } from '../src/ui/chat/speech.ts';
import { speech } from './fixtures/ui/speech.ts';

// The package's public entry also imports Svelte components, which Node cannot load.
const lexer = new URL('./dist/marked/index.js', pathToFileURL(findPackageJSON('svelte-streamdown', import.meta.url)!)).href;
const hooks = registerHooks({
  resolve: (specifier, context, next) => next(specifier === 'svelte-streamdown' ? lexer : specifier, context),
});
const { speaker, spoken } = await import('../src/ui/chat/speech.ts');
hooks.deregister();

const texts = (answer: string) => spoken(answer, 'en').map(({ text }) => text);

function reader(t: TestContext, voices?: Parameters<typeof speech>[0]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = speech(voices);
  let now: Speaking = { missing: false };
  const win = Object.assign(new EventTarget(), f.api, { navigator: { languages: ['fr-CA'] },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) });
  const read = speaker(win as unknown as Window & typeof globalThis, () => 'fr', next => { now = next; })!;
  return { ...f, win, read, get now() { return now; } };
}

test('reads the sentences alone, with short links and paths', () => {
  assert.deepEqual(texts('# Done\n\nSee [the guide](https://a.example/x) and https://www.github.com/a/b?c=1.\n\n'
    + '```sh\nrm -rf /tmp/x\n```\n\n| a | b |\n| - | - |\n| c | d |\n\n- open `src/ui/menu.ts`\n- run `make test` now ✅'),
  ['Done', 'See the guide and github.com.', 'open menu.ts', 'run now']);
  assert.deepEqual(texts('```\ncode\n```\n\n| a |\n| - |\n| b |'), [], 'nothing to read');
  assert.deepEqual(texts('Le 31/12/2026, et/ou demain.'), ['Le 31/12/2026, et/ou demain.']);
  const long = texts('word '.repeat(200));
  assert.ok(long.length > 3 && long.every(text => text.length <= 240));
});

test('gives each paragraph its language, and a short one that of the answer', () => {
  assert.deepEqual(spoken('Le menu est dans la barre.\n\nThe focus is not in the menu.\n\nLe test passe et la page est là.\n\nParfait.', 'en')
    .map(({ lang }) => lang), ['fr', 'en', 'fr', 'fr']);
  assert.equal(spoken('Parfait.', 'en')[0].lang, 'en', 'then that of the page');
});

test('says one sentence after the other, each with a voice of the device', t => {
  const f = reader(t);
  f.read.toggle('a', 'Le menu est là. La page est prête.\n\nThe test is in the list.');
  assert.deepEqual(f.calls, ['cancel', 'Le menu est là.'], 'in the tap itself');
  assert.equal(f.now.reading, 'a');
  f.end();
  f.end();
  assert.deepEqual(f.calls.slice(2), ['La page est prête.', 'The test is in the list.']);
  assert.deepEqual(f.said.map(({ voice }) => voice?.name), ['local fr-CA', 'local fr-CA', 'local en']);
  f.end();
  assert.equal(f.now.reading, undefined);
});

test('stops at once, and a lost end blocks neither the rest nor the next answer', t => {
  const f = reader(t);
  f.read.toggle('a', 'Le menu est là. La page est prête.');
  t.mock.timers.tick(60_000);
  assert.deepEqual(f.calls.slice(2, 4), ['cancel', 'La page est prête.']);
  f.read.toggle('b', 'Le test passe. Le reste suit.');
  assert.equal(f.now.reading, 'b');
  f.read.toggle('b', 'Le test passe. Le reste suit.');
  assert.deepEqual([f.calls.at(-1), f.now.reading], ['cancel', undefined]);
  const { length } = f.calls;
  f.end();
  t.mock.timers.tick(60_000);
  assert.equal(f.calls.length, length, 'a late end starts nothing');
  f.read.toggle('a', 'Le menu est là.');
  f.win.dispatchEvent(new Event('pagehide'));
  assert.equal(f.now.reading, undefined, 'a reload ends it');
  f.read.toggle('a', 'Le menu est là. La page est prête.');
  f.said.at(-1)!.onerror({ error: 'not-allowed' });
  assert.equal(f.now.reading, undefined, 'a refused sound does not try the rest');
});

test('never uses a voice of a server, and says that none is left', t => {
  const f = reader(t, [{ name: 'server', lang: 'fr-FR', localService: false, default: true }]);
  f.read.toggle('a', 'Le menu est là.');
  assert.deepEqual([f.said.length, f.now.missing, f.now.reading], [0, true, undefined]);
  assert.equal(speaker(new EventTarget() as never, () => 'fr', () => {}), undefined);
});

test('hands-free reads the last text of each new answer that ends well, and says once that the agent waits', t => {
  const f = reader(t);
  const answer = (id: string, text: string, more = {}) => ({ id, role: 'assistant', status: 'completed',
    blocks: [{ type: 'text', id: 'x', text: 'Avant.' }, { type: 'text', id, text }], ...more }) as unknown as ChatMessage;
  const heard = (next: ChatMessage[], writing = false) => { f.said.length = 0; f.read.follow(next, writing); const now = f.said.map(({ text }) => text); if (now.length) f.end(); return now; };
  const past = [answer('past', 'Passé.')];
  heard(past);
  f.read.toggleHandsFree();
  assert.deepEqual([f.calls.at(-1), f.now.handsFree], ['Je te lirai les nouvelles réponses.', true]);
  f.end();
  assert.deepEqual(heard([answer('older', 'Vieux.'), ...past]), []);
  assert.deepEqual(heard([...past, answer('a', 'Fini.', { status: 'processing' })]), []);
  const now = [...past, answer('a', 'Fini.')];
  assert.deepEqual([heard(now), heard(now)], [['Fini.'], []]);
  assert.deepEqual(heard([...now, answer('b', 'Raté.', { status: 'failed', outcome: 'x' })]), []);
  assert.deepEqual([heard([...now, answer('c', 'Tapé.')], true), heard([...now, answer('c', 'Tapé.')])], [[], []]);
  const asks = answer('d', '', { status: 'processing', blocks: [{ type: 'permission', labels: { title: 'x' } }] });
  assert.deepEqual([heard([...now, asks]), heard([...now, asks])], [['L’agent attend ta réponse.'], []]);
  f.win.dispatchEvent(new Event('pagehide'));
  assert.deepEqual([heard([...now, answer('e', 'Tard.')]), f.now.handsFree], [[], false]);
});
