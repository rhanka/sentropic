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

function reader(t: TestContext, voices?: Parameters<typeof speech>[0], userAgent = 'Android') {
  if (userAgent !== 'iPhone') t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = speech(voices);
  let now: Speaking = { missing: false };
  const win = Object.assign(new EventTarget(), f.api, { navigator: { languages: ['fr-CA'], userAgent },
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

test('gives each sentence its language, with fallbacks to its paragraph, answer and page', () => {
  assert.deepEqual(spoken('Le menu est dans la barre. The focus is not in the menu. Le test passe et la page est là. By me.\n\nParfait.', 'en')
    .map(({ lang }) => lang), ['fr', 'en', 'fr', 'fr', 'fr']);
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

const answer = (id: string, text: string, more = {}) => ({ id, role: 'assistant', status: 'completed',
    blocks: [{ type: 'text', id: 'x', text: 'Avant.' }, { type: 'text', id, text }], ...more }) as unknown as ChatMessage;

test('hands-free reads only the last text block and skips work notes, history and failed answers', t => {
  const f = reader(t);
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
  assert.deepEqual([heard([...now, answer('c', 'Tapé.')], true), heard([...now, answer('c', 'Tapé.')])], [[], ['Tapé.']]);
  f.win.dispatchEvent(new Event('pagehide'));
  assert.deepEqual([heard([...now, answer('e', 'Tard.')]), f.now.handsFree], [[], false]);
});

test('can split sentences in browsers without Intl.Segmenter', t => {
  const { Segmenter } = Intl;
  Object.assign(Intl, { Segmenter: undefined });
  t.after(() => Object.assign(Intl, { Segmenter }));
  assert.deepEqual(texts('One sentence. Another sentence!'), ['One sentence.', 'Another sentence!']);
});

test('the first iPhone tap speaks immediately; Android waits at most two seconds and arms hands-free', t => {
  const android = reader(t, []);
  android.read.toggleHandsFree();
  assert.deepEqual([android.now.handsFree, android.said.length], [true, 0]);
  android.setVoices([{ name: 'local', lang: 'fr-FR', localService: true, default: true }]);
  assert.equal(android.said[0]?.voice?.name, 'local');
  android.end();
  android.setVoices([]);
  android.read.toggle('a', 'Le menu est prêt.');
  t.mock.timers.tick(1999); assert.equal(android.now.missing, false);
  t.mock.timers.tick(1);
  assert.equal(android.now.missing, true);
  t.mock.timers.tick(2000);
  assert.equal(android.now.missing, false);
  const iphone = reader(t, [], 'iPhone');
  iphone.read.toggle('a', 'Le menu est prêt.');
  assert.deepEqual(iphone.calls, ['cancel', 'Le menu est prêt.']);
});

test('only the newest waiting answer reads after a manual reading or after the page returns', t => {
  const f = reader(t);
  const thread = [answer('old', 'Passé.')];
  f.read.follow(thread, false);
  f.read.toggle('old', 'Je lis cette réponse.');
  f.read.toggleHandsFree();
  thread.push(answer('a', 'Première.'), answer('b', 'Deuxième.'));
  f.read.follow([...thread], false);
  thread.push(answer('c', 'Dernière.'));
  f.read.follow([...thread], false);
  assert.deepEqual(f.calls, ['cancel', 'Je lis cette réponse.']);
  f.end();
  assert.deepEqual(f.said.map(({ text }) => text), ['Je lis cette réponse.', 'Dernière.']);
  f.win.document.visibilityState = 'hidden';
  f.win.document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual([f.now.reading, f.calls.at(-1)], [undefined, 'cancel']);
  f.read.follow([...thread, answer('d', 'Dehors.'), answer('e', 'Retour.')], false);
  assert.equal(f.calls.at(-1), 'cancel');
  f.win.document.visibilityState = 'visible';
  f.win.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.calls.at(-1), 'Retour.');
});

test('uses the iPhone device default after a tap until voices are known', t => {
  const f = reader(t, [], 'iPhone');
  t.after(() => f.read.dispose());
  const text = 'Le menu est là. La page est prête.';
  f.read.toggle('a', text);
  f.read.toggleHandsFree();
  f.read.follow([answer('a', text), answer('b', text)], false);
  for (let sentence = 0; sentence < 4; sentence++) f.end();
  assert.deepEqual(f.said.map(({ text, voice }) => [text, voice]), [
    ['Le menu est là.', null], ['La page est prête.', null],
    ['Le menu est là.', null], ['La page est prête.', null],
  ]);
  f.setVoices([{ name: 'server', lang: 'fr-FR', localService: false, default: true }]);
  f.read.follow([answer('a', text), answer('b', text), answer('c', text)], false);
  assert.deepEqual([f.said.length, f.now.missing], [4, true]);
});

test('reads on a tap when a draft delays hands-free answers', t => {
  const f = reader(t);
  f.read.toggleHandsFree();
  f.end();
  f.read.follow([answer('a', 'En attente.')], true);
  f.read.toggle('a', 'Lecture manuelle.');
  assert.equal(f.calls.at(-1), 'Lecture manuelle.');
  f.end();
  assert.equal(f.calls.at(-1), 'Lecture manuelle.');
});

test('turning hands-free off stops automatic speech and preserves manual reading', t => {
  const f = reader(t);
  f.read.toggleHandsFree();
  f.end();
  f.read.follow([answer('a', 'Lecture automatique.')], false);
  f.read.toggleHandsFree();
  assert.deepEqual([f.calls.at(-1), f.now.reading], ['cancel', undefined]);
  f.read.toggle('a', 'Lecture manuelle.');
  f.read.toggleHandsFree();
  f.read.toggleHandsFree();
  assert.deepEqual([f.calls.at(-1), f.now.reading, f.now.handsFree], ['Lecture manuelle.', 'a', false]);
});

test('confirms hands-free when enabled with a draft', t => {
  const f = reader(t);
  f.read.follow([], true);
  f.read.toggleHandsFree();
  assert.equal(f.calls.at(-1), 'Je te lirai les nouvelles réponses.');
});

test('each active permission on the latest message is announced once', t => {
  const f = reader(t);
  const ask = (id: string, more = {}) => answer(id, '', { status: 'processing',
    blocks: [{ type: 'permission', id, labels: { title: 'x' }, expiresAt: Date.now() + 1000, ...more }] });
  const past = [ask('before', { outcome: 'answered' })];
  f.read.follow(past, false);
  f.read.toggleHandsFree();
  f.end();
  f.read.follow([...past, ask('expired', { expiresAt: 1 })], false);
  f.read.follow([...past, ask('answered', { outcome: 'answered' })], false);
  assert.equal(f.said.length, 1);
  for (const id of ['first', 'second']) {
    const thread = [...past, ask(id)];
    f.read.follow(thread, false);
    f.end();
    f.read.follow(thread, false);
  }
  assert.deepEqual(f.said.slice(1).map(({ text }) => text), Array(2).fill('L’agent attend ta réponse.'));
});

test('reports missing voices for queued answers and clears the notice', t => {
  const f = reader(t, [{ name: 'French', lang: 'fr-FR', localService: true, default: true }]);
  const past = [answer('old', 'Passé.')];
  f.read.follow(past, false);
  f.read.toggleHandsFree();
  f.read.follow([...past, answer('new', 'The test is in the list.')], false);
  f.end();
  assert.equal(f.now.missing, true);
  t.mock.timers.tick(2000);
  assert.equal(f.now.missing, false);
});
