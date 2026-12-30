import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hourOf } from '../src/ui/catalogue/naming.ts';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { legendOf, needsYou, sessionGroups, stateOf, statusLabels, statusSigns, statusTones } from '../src/ui/catalogue/rows.ts';
import type { Entry } from '../src/ui/catalogue/rows.ts';
import { t } from '../src/ui/i18n/text.ts';

const doc = { documentElement: { lang: 'fr' } } as unknown as Document;
const entry = (id: string, row: Partial<SessionRow> = {}, more: Partial<Entry> = {}): Entry => ({
  id, nodeId: 'desk', away: false, row: { sid: 'sid-' + id, operable: true, workStatus: 'idle', cliHost: 'claude', name: 'Session ' + id, ...row }, ...more,
});
const groups = (entries: Entry[], omitted = 0, held?: ReturnType<typeof sessionGroups>) => sessionGroups(doc, entries, omitted, held);
const shape = (all: ReturnType<typeof groups>) => all.map(({ label, sessions }) => [label, ...sessions.map(({ id }) => id)]);

// The signs as the contract of the pane writes them.
const DRAWN = { close: '✕', dot: '●', play: '▶', more: '…', pause: '‖', loop: '↻', circle: '○', point: '·' };
const COLOURS = { error: 'red ', warning: 'orange ', info: '', success: '', neutral: '' };
const signOf = (row: Partial<SessionRow>, more: Partial<Entry> = {}) => {
  const state = stateOf(entry('a', row, more));
  return COLOURS[statusTones[state]] + DRAWN[statusSigns[state]];
};

test('a session has one sign: the first that fits, in the order of the pane', () => {
  const sign = (workStatus: string, activity?: string, loop?: string, more?: Partial<Entry>) => signOf({ workStatus, summary: { activity, loop } }, more);
  for (const word of ['unknown', 'working', 'blocked', 'paused', 'out-of-tokens']) {
    assert.equal(sign(word, 'finished', 'armed', { pending: 1 }), '✕', word);
    assert.equal(sign(word, 'waiting_human', 'armed'), 'red ●', word);
    assert.equal(sign(word, 'stuck', 'armed'), 'red ●', word);
    // Blocked is red also over what is measured: the agent says that it needs a person.
    const measured = [['stalled', 'orange ●'], ['working', '▶'], ['waiting_background', '…']];
    for (const [activity, shown] of measured) assert.equal(sign(word, activity, 'suspended'), word === 'blocked' ? 'red ●' : shown, `${word} ${activity}`);
  }
  assert.deepEqual(['suspended', 'armed', 'none', undefined, 'paused'].map((loop) => sign('unknown', 'idle', loop)), ['‖', '↻', '○', '○', '○']);
  assert.deepEqual(['suspended', 'armed', 'none', undefined].map((loop) => sign('unknown', 'unknown', loop)), ['·', '·', '·', '·'], 'unknown is never idle');
  for (const activity of ['idle', 'unknown', undefined]) {
    assert.deepEqual(['none', undefined, 'armed', 'suspended'].map((loop) => sign('paused', activity, loop)), ['✕', '✕', '‖', '‖'], `paused, ${activity}`);
  }
  assert.equal(sign('idle', 'idle', 'none', { pending: 2 }), 'red ●', 'the open conversation holds a request');
});

test('a row that does not open is finished when it is done, and unknown otherwise, as one of an absent workstation', () => {
  assert.equal(signOf({ operable: false, workStatus: 'done' }), '✕');
  assert.equal(signOf({ operable: false, workStatus: 'done', summary: { activity: 'finished', state: 'unknown' } }), '✕');
  assert.equal(signOf({ workStatus: 'done', summary: { activity: 'idle' } }), '○', 'its work is done, and it still opens');
  assert.equal(signOf({ operable: false, workStatus: 'blocked' }), '·');
  assert.equal(signOf({ excluded: true, workStatus: 'working' }), '·');
  assert.equal(signOf({ workStatus: 'working', summary: { activity: 'waiting_human' } }, { away: true, pending: 1 }), '·', 'what it said last may be old');
  assert.equal(signOf({ summary: { activity: 'finished' } }, { away: true }), '✕', 'a program that has ended does not come back');
});

test('without a measure, the state of an older workstation and the word of the agent give the sign', () => {
  const sign = (workStatus: string, state?: 'busy' | 'waiting' | 'idle' | 'shell' | 'unknown') => signOf({ workStatus, summary: state && { state } });
  assert.deepEqual((['busy', 'waiting', 'idle', 'shell', 'unknown'] as const).map((state) => sign('unknown', state)), ['▶', 'red ●', '○', '·', '·']);
  assert.equal(sign('working', 'idle'), '○', 'the conversation is fresher');
  for (const word of ['idle', 'inactif']) assert.equal(sign(word), '○', word);
  for (const word of ['unknown', 'shell', '', 'done', 'déploiement']) assert.equal(sign(word), '·', word);
});

test('until its state is read, a session at work for its agent is only open, and any state that comes takes the place of this sign', () => {
  // Every session says « working » from its start, also at rest or in front of a question.
  for (const word of ['working', 'busy', 'running', 'Au travail']) {
    for (const summary of [undefined, {}, { name: 'Revue', loop: 'armed' }, { state: 'unknown' as const }, { activity: 'compacting' }]) {
      assert.equal(stateOf(entry('a', { workStatus: word, summary })), 'open', word + JSON.stringify(summary));
    }
  }
  assert.deepEqual([signOf({ workStatus: 'working' }), needsYou(entry('a', { workStatus: 'working' }))], ['·', false]);
  assert.deepEqual(['fr', 'en'].map((lang) => statusLabels({ documentElement: { lang } } as unknown as Document).open), ['session ouverte', 'session open']);
  const read = (summary: SessionRow['summary'], more?: Partial<Entry>) => stateOf(entry('a', { workStatus: 'working', summary }, more));
  assert.deepEqual([read({ activity: 'working' }), read({ state: 'busy' }), read({ activity: 'idle' }), read({ activity: 'unknown' })], ['working', 'working', 'idle', 'unknown']);
  assert.deepEqual([read(undefined, { pending: 1 }), read(undefined, { away: true })], ['waiting', 'unknown']);
});

test('every sign has a name, in both languages, and red alone needs the person', () => {
  for (const lang of ['fr', 'en']) {
    const names = Object.values(statusLabels({ documentElement: { lang } } as unknown as Document));
    assert.equal(new Set(names).size, Object.keys(statusSigns).length, 'two signs never have the same name');
  }
  assert.deepEqual(Object.keys(statusTones).filter((state) => statusTones[state] === 'error'), ['waiting', 'blocked', 'stuck']);
  assert.equal(needsYou(entry('a', { summary: { activity: 'stuck' } })), true);
  assert.equal(needsYou(entry('a', { summary: { activity: 'stalled' } })), false);
});

test('only what no sign says is in words on the row', () => {
  const note = (row: Partial<SessionRow>, more?: Partial<Entry>) => groups([entry('a', row, more)])[0].sessions[0].note;
  for (const workStatus of ['idle', 'unknown', 'shell', '', 'working', 'busy', 'waiting', 'blocked', 'paused']) assert.equal(note({ workStatus }), undefined, workStatus);
  assert.equal(note({ workStatus: 'done' }), 'travail terminé');
  assert.equal(note({ workStatus: 'error', summary: { activity: 'idle' } }), 'en échec');
  assert.equal(note({ workStatus: 'out-of-tokens' }), 'jetons épuisés');
  assert.equal(note({ workStatus: 'déploiement' }), 'déploiement', 'another word is shown as sent');
  assert.equal(note({ workStatus: 'blocked' }, { away: true }), 'poste absent');
  assert.equal(note({ operable: false }), 'Indisponible');
  assert.equal(note({ operable: false, excluded: true }), 'Non partagée');
  assert.equal(note({ operable: false, workStatus: 'done', summary: { activity: 'finished' } }), undefined, 'the cross says it');
});

test('a row says what is left, and a finished one only its model and its time', () => {
  const now = new Date();
  const quota = [{ kind: 'seven_day', used: 57, reset: now.getTime() }, { kind: 'five_hour', used: 100, reset: now.getTime() }];
  const summary = { activity: 'idle', model: 'claude-opus-5-6', contextUsed: 38, quota, lastProgressAt: now.getTime(), lastLine: 'Fait' };
  const shown = (row: Partial<SessionRow>, more?: Partial<Entry>) => {
    const { status, model, facts, preview, relativeTime } = groups([entry('a', row, more)])[0].sessions[0];
    return { status, model, facts, preview, relativeTime };
  };
  const hour = hourOf(doc, now.getTime());
  const facts = ['contexte\u00a0: reste 62\u00a0%', `quota\u00a0: reste 0\u00a0%\u00a0(5\u00a0h, retour ${hour}), 43\u00a0%\u00a0(7\u00a0j)`];
  assert.deepEqual(shown({ summary }), { status: 'idle', model: 'Opus 5.6', facts, preview: 'Fait', relativeTime: hour });
  const last = { status: 'finished', model: 'Opus 5.6', facts: [], preview: 'Fait', relativeTime: hour };
  assert.deepEqual(shown({ operable: false, workStatus: 'done', summary: { ...summary, activity: 'finished' } }), last);
  assert.deepEqual(shown({ summary: { ...summary, activity: 'finished' } }), last, 'also when its terminal still opens');
  const pending = (activity: string) => groups([entry('a', { summary: { activity } }, { pending: 2 })])[0].sessions[0].pendingCount;
  assert.deepEqual(['idle', 'finished'].map(pending), [2, undefined], 'nobody answers a session that is finished');
  const away = { status: 'unknown', model: undefined, facts: [], preview: undefined, relativeTime: undefined };
  assert.deepEqual(shown({ summary }, { away: true }), away);
  assert.deepEqual(shown({}), { ...away, status: 'idle' }, 'nothing is invented');
  assert.deepEqual(shown({ summary: { contextUsed: 100 } }).facts, ['contexte\u00a0: reste 0\u00a0%'], 'nothing left is not unknown');
  const later = new Date(now.getTime() + 3 * 86_400_000);
  const [back] = shown({ summary: { quota: [{ kind: 'seven_day', used: 100, reset: later.getTime() }] } }).facts!;
  assert.equal(back, `quota\u00a0: reste 0\u00a0%\u00a0(7\u00a0j, retour ${hourOf(doc, later.getTime(), now)})`);
  assert.match(back, new RegExp(`retour ${later.getDate()} .*\\d\\d:\\d\\d\\)$`), 'the day comes with the hour when it is not today');
  const yesterday = new Date(now.getTime() - 86_400_000);
  assert.equal(shown({ summary: { lastProgressAt: yesterday.getTime() } }).relativeTime, hourOf(doc, yesterday.getTime(), now, true));
});

test('a row says what waits around a session, none included, and which model answered in place of the one that was asked', () => {
  const shown = (summary: SessionRow['summary']) => groups([entry('a', { summary })])[0].sessions[0];
  const facts = (summary: SessionRow['summary']) => shown(summary).facts!.map((text) => text.replaceAll('\u00a0', ' '));
  const all = { seat: 47, messages: 2, gateway: 'rate-limited', jobs: { open: 1, attention: 4 } };
  assert.deepEqual(facts(all), ['siège 47', 'passerelle : limite atteinte', 'messages en attente : 2', 'travaux ouverts : 1, à voir : 4']);
  assert.deepEqual(facts({ messages: 0, jobs: { open: 0, attention: 0 } }), ['messages : 0', 'travaux : 0'], 'none is said, as it is not unknown');
  assert.deepEqual([facts({}), facts({ messages: -1, jobs: { open: 1 }, seat: 0, gateway: 'on' })], [[], []]);
  const routed = { model: 'claude-opus-5-6', served: 'gpt-5.4', gateway: 'idle' };
  assert.deepEqual([shown(routed).model, shown(routed).served, facts(routed)], ['Opus 5.6', 'servi par GPT-5.4', ['passerelle : au repos']]);
  const ended = shown({ ...all, ...routed, activity: 'finished' });
  assert.deepEqual([ended.model, ended.served, ended.facts], ['Opus 5.6', undefined, []], 'nothing waits around a session that is finished');
});

test('the list says once what its figures are, and only of those that a row shows', () => {
  const shared = t(doc, 'sessions.sharedOnly');
  /** What stands before the last line, which is there as soon as one session is. */
  const legend = (...entries: Entry[]) => {
    const lines = legendOf(doc, entries).split('\n');
    assert.equal(lines.pop(), entries.length ? shared : '');
    return lines.join('\n');
  };
  const [sampled, overlap, seats] = (['sessions.sampled', 'sessions.overlap', 'sessions.seats'] as const).map((key) => t(doc, key));
  const quiet = entry('a', { summary: { activity: 'idle', model: 'claude-opus-5-6', contextUsed: 38 } });
  assert.deepEqual([legend(), legend(quiet)], ['', '']);
  for (const summary of [{ messages: 0 }, { gateway: 'off' }]) assert.equal(legend(quiet, entry('b', { summary })), sampled);
  assert.equal(legend(entry('a', { summary: { seat: 1 } })), seats);
  for (const jobs of [{ open: 0, attention: 2 }, { open: 3, attention: 0 }]) assert.equal(legend(entry('a', { summary: { jobs } })), sampled);
  const all = { messages: 1, jobs: { open: 1, attention: 1 }, seat: 2 };
  assert.equal(legend(entry('a', { summary: all }), entry('b', { summary: all })), [sampled, overlap, seats].join(' '));
  const silent = [entry('a', { summary: { ...all, activity: 'finished' } }), entry('b', { summary: all }, { away: true }), entry('c', { summary: all, operable: false })];
  assert.deepEqual([legend(...silent), ...groups(silent)[0].sessions.map(({ facts }) => facts)], ['', [], [], []], 'no row shows them');
});

test('the sessions that need the person come first, and one group alone has no heading', () => {
  const [a, b, c, d] = [entry('a'), entry('b', { summary: { state: 'waiting' } }), entry('c', { workStatus: 'blocked' }), entry('d', { summary: { activity: 'stuck' } })];
  assert.deepEqual(shape(groups([a])), [['', 'a']]);
  assert.deepEqual(shape(groups([a, b, c, d])), [['Ont besoin de toi', 'b', 'c', 'd'], ['Autres sessions', 'a']]);
  assert.deepEqual(shape(groups([b])), [['', 'b']]);
  assert.deepEqual(groups([a, b], 3).map((group) => group.omittedCount), [undefined, 3]);
  assert.deepEqual(groups([]), []);
});

test('a list under a finger keeps its places, and takes the new sessions at the end', () => {
  const before = groups([entry('a'), entry('b')]);
  const now = [entry('new'), entry('b', { summary: { state: 'waiting' } }), entry('a')];
  assert.deepEqual(shape(groups(now, 0, before)), [['', 'a', 'b', 'new']]);
  assert.equal(groups(now, 0, before)[0].sessions[1].status, 'waiting', 'its state is up to date where it is');
  assert.deepEqual(shape(groups(now)), [['Ont besoin de toi', 'b'], ['Autres sessions', 'new', 'a']]);
});

test('session details distinguish stations and duplicate titles without repeating workspace headings', () => {
  const detail = (...entries: Entry[]) => groups(entries).flatMap(({ sessions }) => sessions.map((session) => session.detail));
  const alpha = { workspaceName: 'Alpha' };
  assert.deepEqual(detail(entry('a', alpha), entry('b', alpha)), [undefined, undefined]);
  assert.deepEqual(detail(entry('a', alpha), entry('b', { workspaceName: 'Beta', name: 'Beta' })), [undefined, undefined]);
  assert.deepEqual(detail(entry('a'), entry('b', {}, { nodeId: 'studio' })), [undefined, undefined], 'the identifier of a workstation is not its name');
  const named = { station: 'Bureau de Zoé' };
  assert.deepEqual(detail(entry('a', alpha, named), entry('b', {}, named)), [undefined, undefined], 'one workstation is named above the list');
  assert.deepEqual(detail(entry('a', alpha, named), entry('b', { workspaceName: 'Beta' }, { nodeId: 'studio' })), ['Bureau de Zoé', undefined]);
  const [first, second] = detail(entry('a', { name: 'Revue', startedAt: '2026-01-02T10:00:00Z' }), entry('b', { name: 'Revue', startedAt: '2026-01-03T11:00:00Z' }));
  assert.ok(first && second && first !== second, 'two sessions of the same name show their start');
});

test('the preview is one line, and an absent workstation has none', () => {
  const preview = (lastLine: unknown, away = false) => groups([entry('a', { summary: { lastLine } as SessionRow['summary'] }, { away })])[0].sessions[0].preview;
  assert.equal(preview('  Tests\nverts \u202e ok '), 'Tests verts ok');
  for (const nothing of [undefined, '', 42, null]) assert.equal(preview(nothing), undefined);
  assert.equal(preview('Tests verts', true), undefined);
});
