import assert from 'node:assert/strict';
import { findPackageJSON, registerHooks } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { ChatMessage } from '../src/ui/ds/contract.ts';

// The package's public entry also imports Svelte components, which Node cannot load.
const lexer = new URL('./dist/marked/index.js', pathToFileURL(findPackageJSON('svelte-streamdown', import.meta.url)!)).href;
const hooks = registerHooks({
  resolve: (specifier, context, next) => next(specifier === 'svelte-streamdown' ? lexer : specifier, context),
});
const { conversationReader, linesOf: spoken } = await import('../src/ui/chat/speech.ts');
hooks.deregister();

const texts = (answer: string) => spoken(answer, 'en').map(({ text }) => text);

function reader() {
  const said: { text: string }[] = [];
  let end = () => {};
  const win = Object.assign(new EventTarget(), { navigator: {},
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) });
  const read = conversationReader(win as unknown as Window, { stop() {}, close() {},
    say(line, tell) { said.push(line); end = () => tell('done'); } }, () => 'fr', () => {})!;
  return { said, read, end: () => end() };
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

const answer = (id: string, text: string, more = {}) => ({ id, role: 'assistant', status: 'completed',
    blocks: [{ type: 'text', id: 'x', text: 'Avant.' }, { type: 'text', id, text }], ...more }) as unknown as ChatMessage;

test('hands-free reads only the last text block and skips work notes, history and failed answers', () => {
  const f = reader();
  const heard = (next: ChatMessage[], writing = false) => { f.said.length = 0; f.read.follow(next, writing); const now = f.said.map(({ text }) => text); if (now.length) f.end(); return now; };
  const past = [answer('past', 'Passé.')];
  heard(past);
  f.read.toggleHandsFree();
  assert.equal(f.said.at(-1)?.text, 'Je te lirai les nouvelles réponses.');
  f.end();
  assert.deepEqual(heard([answer('older', 'Vieux.'), ...past]), []);
  assert.deepEqual(heard([...past, answer('a', 'Fini.', { status: 'processing' })]), []);
  const now = [...past, answer('a', 'Fini.')];
  assert.deepEqual([heard(now), heard(now)], [['Fini.'], []]);
  assert.deepEqual(heard([...now, answer('b', 'Raté.', { status: 'failed', outcome: 'x' })]), []);
  assert.deepEqual([heard([...now, answer('c', 'Tapé.')], true), heard([...now, answer('c', 'Tapé.')])], [[], ['Tapé.']]);
});

test('can split sentences in browsers without Intl.Segmenter', t => {
  const { Segmenter } = Intl;
  Object.assign(Intl, { Segmenter: undefined });
  t.after(() => Object.assign(Intl, { Segmenter }));
  assert.deepEqual(texts('One sentence. Another sentence!'), ['One sentence.', 'Another sentence!']);
});

test('each active permission on the latest message is announced once', () => {
  const f = reader();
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
