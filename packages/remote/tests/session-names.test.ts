import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentOf, hourOf, readable, startOf, stationOf, titleOf } from '../src/ui/catalogue/naming.ts';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';

const page = (lang: string) => ({ documentElement: { lang } }) as unknown as Document;
const startedAt = '2026-12-23T14:51:00.000Z';
const now = new Date(startedAt);
const sid = '9f2c1b7a-1111-4222-8333-a1b2c3d4e5f6';
const row = (data: Partial<SessionRow>): SessionRow => ({ sid, operable: true, workStatus: 'idle', cliHost: 'claude', startedAt, ...data });
const title = (data: Partial<SessionRow>, lang = 'fr') => titleOf(page(lang), row(data), now).title;
const hour = (lang: string) => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }).format(now);

test('a session takes its name from the person, conversation, workspace or local start time', () => {
  const summary = { name: 'Maquettes du chat' };
  assert.equal(title({ name: 'Correctif passkey', workspaceName: 'sentropic', summary }), 'Correctif passkey');
  assert.equal(title({ name: 'sentropic', workspaceName: 'sentropic', summary }), 'Maquettes du chat', 'a name that repeats the workspace says nothing');
  assert.equal(title({ name: 'sentropic-7f3a9c21', workspaceName: 'Sentropic', summary }), 'Maquettes du chat', 'nor does its technical form');
  assert.equal(title({ name: 'Claude', summary }), 'Maquettes du chat', 'nor the name of the tool');
  assert.equal(title({ name: 'sentropic', workspaceLabel: 'sentropic' }), 'sentropic');
  assert.equal(title({ name: sid }), `Session démarrée à ${hour('fr')}`);
  assert.equal(title({}, 'en'), `Session started at ${hour('en')}`);
  assert.equal(title({ startedAt: undefined }), 'Session sans nom');
  assert.equal(title({ cliHost: undefined }, 'en'), `Session started at ${hour('en')}`);
  assert.equal(title({ startedAt: undefined, cliHost: undefined }, 'en'), 'Unnamed session');
  assert.deepEqual([titleOf(page('fr'), row({ name: 'Revue' })).given, titleOf(page('fr'), row({ summary })).given], [true, false]);
});

test('no identifier, number or path of a machine reaches the screen', () => {
  for (const name of [sid, sid.toUpperCase(), sid.replaceAll('-', ''), '01J8ZQ5V7W9XK3M2N4P6R8T0AB', '7f3a 9c21', '1342', '/', '…', ' ', '', undefined, 42]) {
    assert.equal(readable(name), '', String(name));
  }
  assert.equal(readable('worker-1', 'worker-1'), '', 'the identifier itself, whatever its form');
  for (const [name, shown] of [
    ['sentropic-7f3a9c21', 'sentropic'], ['7f3a9c21-sentropic', 'sentropic'], ['Revue 7f3a9c21 du chat', 'Revue du chat'],
    [`claude (${sid})`, 'claude'], ['claude-20261223-145100', 'claude'], ['sentropic sentropic', 'sentropic'],
    ['/home/me/src/sentropic', 'sentropic'], ['C:\\work\\Alpha', 'Alpha'], ['a\u202eb\nc', 'a b c'],
  ]) assert.equal(readable(name), shown);
});

test('the words of a person are kept as they are', () => {
  for (const name of ['Revue PR 1342', 'Passage à C#', 'feat/remote-screen', 'v2.1.0', 'Façade', '🚀', '东京 2']) assert.equal(readable(name), name);
  const long = readable('Une phrase longue '.repeat(3) + 'et encore des mots pour dépasser la limite du titre');
  assert.ok([...long].length <= 80 && long.endsWith('…') && !long.includes(' …'), long);
});

test('the name of a workstation is shown whole, or not at all', () => {
  for (const name of ['Bureau de Zoé 🌻', 'Bora Bora', 'Poste 12', 'C# / F#', '東京の机', 'x'.repeat(64)]) assert.equal(stationOf(name, 'desk'), name);
  assert.equal(stationOf('  Atelier ', 'desk'), 'Atelier');
  for (const unfit of [
    undefined, null, 42, {}, '', '  ', '---', 'desk', ' DESK ', '1342', sid, `Bureau ${sid}`, 'node-7f3a9c21', 'é'.repeat(33), 'x'.repeat(60) + '     ',
    'Bureau\nde Zoé', 'Bureau\u2028', 'a\u202eb', 'a\u200bb', '\ud83c', 'a\u0000',
  ]) assert.equal(stationOf(unfit, 'desk'), '', JSON.stringify(unfit));
});

test('a known tool has its name, any other one the word of its workstation', () => {
  assert.deepEqual(['claude', 'Codex', 'claude-code', 'aider', undefined].map((cliHost) => agentOf(row({ cliHost }))), ['Claude', 'Codex', 'Claude', 'aider', '']);
});

test('a start on another day carries its day', () => {
  const later = new Date(now.getTime() + 3 * 86_400_000);
  assert.equal(startOf(page('fr'), row({}), now), hour('fr'));
  assert.ok(startOf(page('fr'), row({}), later).includes(String(now.getDate())));
  assert.equal(startOf(page('fr'), row({ startedAt: 'yesterday' }), now), '');
  assert.equal(hourOf(page('fr'), now.getTime(), now, true), hour('fr'));
  const day = new Intl.DateTimeFormat('fr', { day: 'numeric', month: 'short' }).format(now);
  assert.equal(hourOf(page('fr'), now.getTime(), later, true), day, 'the day alone where there is little room');
  assert.equal(hourOf(page('fr'), undefined, now), '');
});
