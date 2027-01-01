import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { answerReader, type Message, type Reading, type Voice } from '../src/speech/index.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const lines = (text: string) => text.split(/(?<=\.) /u).map(text => ({ text, lang: 'fr' }));

/** A voice without an engine. A sentence lasts until `end`. */
function reader(starts = true) {
  const calls: string[] = [];
  const said: { text: string }[] = [];
  let tell: Parameters<Voice['say']>[1];
  let now: Reading = { missing: false };
  let request: string | undefined;
  const win = Object.assign(new EventTarget(), { navigator: {},
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) });
  const read = answerReader({ window: win as unknown as Window, waiting: () => request,
    voice: { stop() { calls.push('cancel'); }, close() {},
      say(line, next) { calls.push(line.text); said.push(line); tell = next; if (starts) next('started'); } },
    phrase: text => ({ text, lang: 'fr' }), changed: next => { now = next; } })!;
  return { calls, said, win, read: { ...read, toggle: (id: string, text: string) => read.toggle(id, lines(text)) },
    get now() { return now; }, end: (event: Parameters<typeof tell>[0] = 'done') => tell(event), ask(id: string) { request = id; } };
}
const answer = (id: string, text: string, answer: Message['answer'] = 'done'): Message => ({ id, answer, lines: () => lines(text) });

test('stops at once, and a late end or a refused sound starts nothing', () => {
  const f = reader();
  f.read.toggle('a', 'Le menu est là. La page est prête.');
  assert.deepEqual(f.calls, ['cancel', 'Le menu est là.'], 'in the tap itself');
  f.end();
  assert.equal(f.calls.at(-1), 'La page est prête.');
  f.read.toggle('b', 'Le test passe. Le reste suit.');
  assert.equal(f.now.reading, 'b');
  f.read.toggle('b', 'Le test passe. Le reste suit.');
  assert.deepEqual([f.calls.at(-1), f.now.reading], ['cancel', undefined]);
  const { length } = f.calls;
  f.end();
  assert.equal(f.calls.length, length, 'a late end starts nothing');
  f.read.toggle('a', 'Le menu est là.');
  f.win.dispatchEvent(new Event('pagehide'));
  assert.equal(f.now.reading, undefined, 'a reload ends it');
  f.read.toggle('a', 'Le menu est là. La page est prête.');
  f.end('refused');
  assert.equal(f.now.reading, undefined, 'a refused sound does not try the rest');
});

test('hands-free reads neither the history nor a failed answer', () => {
  const f = reader();
  const past = [answer('past', 'Passé.')];
  f.read.follow([], false);
  f.read.toggleHandsFree();
  f.read.follow(past, false);
  f.end();
  for (const next of [[answer('older', 'Vieux.'), ...past], [...past, answer('a', 'Raté.', 'failed')], [...past, answer('b', 'Fini.', 'writing')]]) f.read.follow(next, false);
  assert.equal(f.said.length, 1);
  f.read.follow([...past, answer('b', 'Fini.')], false);
  assert.equal(f.calls.at(-1), 'Fini.');
});

test('only the newest waiting answer reads after a manual reading or after the page returns', () => {
  const f = reader();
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

test('an answer without a sound yet gives way to a newer one', () => {
  const f = reader(false);
  const history = [answer('old', 'Passé.')];
  f.read.follow(history, false);
  f.read.toggleHandsFree();
  f.end();
  const thread = [...history, answer('a', 'Première.')];
  f.read.follow(thread, false);
  f.read.follow([...thread, answer('b', 'Deuxième.')], false);
  assert.deepEqual(f.calls.slice(-3), ['Première.', 'cancel', 'Deuxième.']);
});

test('reads on a tap when a draft delays hands-free answers', () => {
  const f = reader();
  const history = [answer('old', 'Passé.')];
  f.read.follow(history, false);
  f.read.toggleHandsFree();
  f.end();
  f.read.follow([...history, answer('a', 'En attente.')], true);
  f.read.toggle('a', 'Lecture manuelle.');
  assert.equal(f.calls.at(-1), 'Lecture manuelle.');
  f.end();
  assert.equal(f.calls.at(-1), 'Lecture manuelle.');
});

test('turning hands-free off stops automatic speech and preserves manual reading', () => {
  const f = reader();
  const history = [answer('old', 'Passé.')];
  f.read.follow(history, false);
  f.read.toggleHandsFree();
  f.end();
  f.read.follow([...history, answer('a', 'Lecture automatique.')], false);
  f.read.toggleHandsFree();
  assert.deepEqual([f.calls.at(-1), f.now.reading], ['cancel', undefined]);
  f.read.toggle('a', 'Lecture manuelle.');
  f.read.toggleHandsFree();
  f.read.toggleHandsFree();
  assert.deepEqual([f.calls.at(-1), f.now.reading, f.now.handsFree], ['Lecture manuelle.', 'a', false]);
});

test('confirms hands-free when enabled with a draft, and announces a request once', () => {
  const f = reader();
  f.read.follow([], true);
  f.read.toggleHandsFree();
  assert.equal(f.calls.at(-1), 'hands-free');
  f.end();
  for (const id of ['first', 'first', 'second']) { f.ask(id); f.read.follow([], false); f.end(); }
  assert.deepEqual(f.said.slice(1).map(({ text }) => text), ['waiting', 'waiting']);
});

test('Stop drops the waiting answer and ignores a late completion', () => {
  const f = reader();
  const history = [answer('old', 'Passé.')];
  f.read.follow(history, false);
  f.read.toggle('old', 'Lecture manuelle.');
  f.read.toggleHandsFree();
  const thread = [...history, answer('a', 'En attente.')];
  f.read.follow(thread, false);
  f.read.stop();
  f.end();
  f.read.follow(thread, false);
  f.win.document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(f.calls, ['cancel', 'Lecture manuelle.', 'cancel']);
  f.read.follow([...thread, answer('b', 'Nouvelle réponse.')], false);
  assert.equal(f.calls.at(-1), 'Nouvelle réponse.');
});

test('announces a request that arrives while hidden once on return', () => {
  const f = reader();
  f.read.toggleHandsFree();
  f.end();
  f.win.document.visibilityState = 'hidden';
  f.win.document.dispatchEvent(new Event('visibilitychange'));
  f.ask('hidden-request');
  f.read.follow([], false);
  assert.equal(f.said.length, 1);
  f.win.document.visibilityState = 'visible';
  f.win.document.dispatchEvent(new Event('visibilitychange'));
  f.end();
  f.win.document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(f.said.map(({ text }) => text), ['hands-free', 'waiting']);
});

test('reports missing voices for queued answers and clears the notice', () => {
  const f = reader();
  f.read.toggle('new', 'The test is in the list.');
  f.end('missing');
  assert.equal(f.now.missing, true);
  vi.advanceTimersByTime(2000);
  assert.equal(f.now.missing, false);
});
