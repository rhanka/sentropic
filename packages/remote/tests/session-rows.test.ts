import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { sessionGroups, stateOf, statusLabels, statusTones } from '../src/ui/catalogue/rows.ts';
import type { Entry } from '../src/ui/catalogue/rows.ts';

const doc = { documentElement: { lang: 'fr' } } as unknown as Document;
const entry = (id: string, row: Partial<SessionRow> = {}, more: Partial<Entry> = {}): Entry => ({
  id, nodeId: 'desk', away: false, row: { sid: 'sid-' + id, operable: true, workStatus: 'idle', cliHost: 'claude', name: 'Session ' + id, ...row }, ...more,
});
const groups = (entries: Entry[], omitted = 0, held?: ReturnType<typeof sessionGroups>) => sessionGroups(doc, entries, omitted, held);
const shape = (all: ReturnType<typeof groups>) => all.map(({ label, sessions }) => [label, ...sessions.map(({ id }) => id)]);

test('a state is shown only when it helps', () => {
  const state = (workStatus: string, summary?: SessionRow['summary'], more: Partial<Entry> = {}) => stateOf(entry('a', { workStatus, summary }, more));
  for (const quiet of ['idle', 'unknown', 'shell', '']) assert.equal(state(quiet), '', quiet);
  for (const working of ['working', 'busy', 'running', 'au travail']) assert.equal(state(working), 'working', working);
  for (const word of ['blocked', 'out-of-tokens', 'paused', 'failed']) assert.equal(state(word, { state: 'busy' }), word, 'the workstation alone knows it');
  assert.equal(state('déploiement'), 'déploiement', 'another word is shown as sent');
  assert.equal(state('working', { state: 'idle' }), '', 'the conversation is fresher');
  assert.equal(state('idle', { state: 'busy' }), 'working');
  assert.equal(state('working', { state: 'waiting' }), 'waiting');
  assert.equal(state('idle', undefined, { pending: 2 }), 'waiting');
  assert.equal(state('working', { state: 'waiting' }, { away: true }), 'away', 'what an absent workstation said last may be old');
  assert.equal(stateOf(entry('a', { excluded: true })), 'off');
  assert.equal(stateOf(entry('a', { operable: false })), 'closed');
  assert.deepEqual(Object.keys(statusLabels(doc)), Object.keys(statusTones));
});

test('the sessions that wait for the person come first, and one group alone has no heading', () => {
  const [a, b, c] = [entry('a'), entry('b', { summary: { state: 'waiting' } }), entry('c', { workStatus: 'blocked' })];
  assert.deepEqual(shape(groups([a])), [['', 'a']]);
  assert.deepEqual(shape(groups([a, b, c])), [['À toi de répondre', 'b', 'c'], ['Autres sessions', 'a']]);
  assert.deepEqual(shape(groups([b])), [['', 'b']]);
  assert.deepEqual(groups([a, b], 3).map((group) => group.omittedCount), [undefined, 3]);
  assert.deepEqual(groups([]), []);
});

test('a list under a finger keeps its places, and takes the new sessions at the end', () => {
  const before = groups([entry('a'), entry('b')]);
  const now = [entry('new'), entry('b', { summary: { state: 'waiting' } }), entry('a')];
  assert.deepEqual(shape(groups(now, 0, before)), [['', 'a', 'b', 'new']]);
  assert.equal(groups(now, 0, before)[0].sessions[1].status, 'waiting', 'its state is up to date where it is');
  assert.deepEqual(shape(groups(now)), [['À toi de répondre', 'b'], ['Autres sessions', 'new', 'a']]);
});

test('the second line says only what tells two sessions apart', () => {
  const detail = (...entries: Entry[]) => groups(entries).flatMap(({ sessions }) => sessions.map((session) => session.detail));
  const alpha = { workspaceName: 'Alpha' };
  assert.deepEqual(detail(entry('a', alpha), entry('b', alpha)), [undefined, undefined]);
  assert.deepEqual(detail(entry('a', alpha), entry('b', { workspaceName: 'Beta', name: 'Beta' })), ['Alpha', undefined], 'nor twice the same word');
  assert.deepEqual(detail(entry('a'), entry('b', {}, { nodeId: 'studio' })), [undefined, undefined], 'the identifier of a workstation is not its name');
  const named = { station: 'Bureau de Zoé' };
  assert.deepEqual(detail(entry('a', alpha, named), entry('b', {}, named)), [undefined, undefined], 'one workstation is named above the list');
  assert.deepEqual(detail(entry('a', alpha, named), entry('b', { workspaceName: 'Beta' }, { nodeId: 'studio' })), ['Bureau de Zoé · Alpha', 'Beta']);
  const [first, second] = detail(entry('a', { name: 'Revue', startedAt: '2026-01-02T10:00:00Z' }), entry('b', { name: 'Revue', startedAt: '2026-01-03T11:00:00Z' }));
  assert.ok(first && second && first !== second, 'two sessions of the same name show their start');
});

test('the preview is one line, and an absent workstation has none', () => {
  const preview = (lastLine: unknown, away = false) => groups([entry('a', { summary: { lastLine } as SessionRow['summary'] }, { away })])[0].sessions[0].preview;
  assert.equal(preview('  Tests\nverts \u202e ok '), 'Tests verts ok');
  for (const nothing of [undefined, '', 42, null]) assert.equal(preview(nothing), undefined);
  assert.equal(preview('Tests verts', true), undefined);
});
