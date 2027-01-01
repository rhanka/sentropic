import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { browserFixture, button, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { fleet } from './fixtures/ui/fleet.ts';

const says = (key: keyof typeof messages) => messages[key].fr;

function page(t: TestContext, rows: readonly SessionRow[], view?: string, locale = 'fr') {
  const f = browserFixture();
  if (view) f.window.localStorage.setItem('sentropic.remote.pane.view', view);
  f.root.ownerDocument.documentElement.lang = locale;
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  let seq = 0;
  for (let part = 0; part * 16 < rows.length; part++) {
    socket.emit({ ...snapshotPart(++seq, 'desk', 'a', rows.slice(part * 16, part * 16 + 16) as typeof work[]), part });
  }
  socket.emit({ ...snapshotEnd(++seq, 'desk', 'a'), partCount: seq - 1, totalRows: rows.length });
  const texts = (selector: string) => [...f.root.querySelectorAll(selector)].map((node) => node.textContent!.trim());
  return {
    ...f, app, socket,
    async unfold() {
      f.root.querySelector<HTMLButtonElement>(`button[aria-label="${says('pane.more')}"]`)!.click();
      await f.window.happyDOM.waitUntilComplete();
      [...f.root.ownerDocument.querySelectorAll<HTMLButtonElement>('[role=menuitem]')].find((node) => node.textContent!.includes(says('pane.expandAll')))!.click();
    },
    line: (name: string) => [...f.root.querySelectorAll<HTMLButtonElement>('.groupLine .group')].find((node) => node.querySelector('span')!.textContent === name)!,
    current: () => [...f.root.querySelectorAll('.remote-pane [aria-current=true]')].map((node) => node.getAttribute('aria-label')!.split(' · ')[0]),
    portfolios: () => texts('.groupLine:not(.repo) .group > span:first-of-type'),
    repositories: () => texts('.groupLine.repo .group > span:first-of-type'),
    sessions: () => texts('[data-session-id] .st-chatSessionList__title'),
    change: (...rows: SessionRow[]) => socket.emit({ t: 'cat.delta', ch: 1, catSeq: ++seq, nodeId: 'desk', upserts: rows as typeof work[], removes: [] }),
    remove: (...sids: string[]) => socket.emit({ t: 'cat.delta', ch: 1, catSeq: ++seq, nodeId: 'desk', upserts: [], removes: sids }),
    /** The workstation leaves: its last rows stay. */
    away: () => socket.emit({ ...snapshotEnd(++seq, 'desk', 'b'), partCount: 0, totalRows: 0, offline: true }),
    returns: (row: SessionRow) => {
      socket.emit(snapshotPart(++seq, 'desk', 'c', [row]));
      socket.emit({ ...snapshotEnd(++seq, 'desk', 'c'), totalRows: 1 });
    },
    async search(text: string) {
      if (!f.root.querySelector('input[type=search]')) f.root.querySelector<HTMLButtonElement>('button.search')!.click();
      await f.window.happyDOM.waitUntilComplete();
      const field = f.root.querySelector<HTMLInputElement>('input[type=search]')!;
      field.value = text;
      field.dispatchEvent(new f.window.Event('input', { bubbles: true }) as never);
    },
  };
}

const at = (sid: string, portfolio: number, repo: number, more: Partial<SessionRow> = {}): SessionRow => ({
  ...work, sid, name: 'Session ' + sid, workspaceId: 'personal', workspaceLabel: 'depot-' + repo, repoId: 'R' + repo, repoOrder: repo,
  portfolioId: 'P' + portfolio, portfolioName: 'Portefeuille ' + portfolio, portfolioOrder: portfolio, ...more,
});

test('portfolios and repositories follow their order and a session that waits moves nothing', async (t) => {
  const last = at('a', 2, 9);
  const alone = { ...work, sid: 'i', name: 'Autre' };
  const f = page(t, [last, at('b', 0, 5), at('c', 0, 3), at('d', 0, 3, { role: 'Conductor' }), at('e', 1, 1),
    at('f', 7, 2, { portfolioOrder: undefined, portfolioName: 'Zeste' }), at('g', 6, 2, { portfolioOrder: undefined, portfolioName: 'Écume' }),
    { ...work, sid: 'h', name: 'Seule' }, alone]);
  await f.unfold();
  const portfolios = ['Portefeuille 0', 'Portefeuille 1', 'Portefeuille 2', 'Écume', 'Zeste', says('pane.outside')];
  const sessions = ['depot-3', 'Session c', 'Session b', 'Session e', 'Session a', 'Session g', 'Session f', 'Seule', 'Autre'];
  const place = () => [f.portfolios(), f.sessions()];
  assert.deepEqual(place(), [portfolios, sessions]);
  assert.deepEqual(f.repositories().slice(0, 2), ['depot-3', 'depot-5']);
  const list = f.root.querySelector('aside')!;
  for (const type of ['pointerenter', 'pointerleave']) {
    list.dispatchEvent(new f.window.Event(type) as never);
    for (const row of [last, alone]) f.change({ ...row, summary: { activity: 'waiting_human' } });
    assert.deepEqual(place(), [portfolios, sessions], type);
  }
  f.change({ ...alone, workStatus: 'blocked' });
  f.line(says('pane.outside')).click();
  assert.ok(f.line(says('pane.outside')).querySelector('[data-sign=blocking]'));
});

test('repository IDs keep their own lines and sessions without one group by folder', async (t) => {
  const f = page(t, [at('a', 0, 1, { parentSid: 'b' }), at('b', 0, 1), at('c', 0, 2, { workspaceLabel: 'depot-1' }), at('d', 1, 1),
    at('e', 0, 1, { repoId: undefined }), at('f', 0, 1, { repoId: undefined, workspaceId: 'another-workspace' })]);
  await f.unfold();
  assert.deepEqual(f.repositories(), ['depot-1', 'depot-1', 'depot-1', 'depot-1']);
  assert.ok(button(f.root, 'Session b').closest('[data-row]')!.contains(button(f.root, 'Session a')));
  assert.equal(button(f.root, 'Session e').closest('ul'), button(f.root, 'Session f').closest('ul'));
});

test('what is wrong above a parent leaves its own sub-sessions in place, and a loop hides nobody', async (t) => {
  const f = page(t, [at('a', 0, 1, { parentSid: 'b' }), at('b', 0, 1, { parentSid: 'far' }), at('far', 0, 2),
    at('x', 0, 1, { parentSid: 'y' }), at('y', 0, 1, { parentSid: 'x' }), at('z', 0, 1, { parentSid: 'x' }), at('s', 0, 1, { parentSid: 's' })]);
  await f.unfold();
  assert.equal(f.sessions().length, 7);
  const holds = (parent: string, child: string) => button(f.root, 'Session ' + parent).closest('[data-row]')!.contains(button(f.root, 'Session ' + child));
  assert.deepEqual([holds('b', 'a'), holds('far', 'b'), holds('x', 'z'), holds('x', 'y'), holds('y', 'x')], [true, false, true, false, false]);
});

test('the spoken name of a row ends with its state, which its description does not say again', (t) => {
  const f = page(t, [at('a', 0, 1, { role: 'reviewer', summary: { activity: 'waiting_human', model: 'claude-opus-5-6' } }), at('b', 0, 1, { operable: false, excluded: true })]);
  const heard = ['Session a', 'Session b'].map((name) => {
    const row = [...f.root.querySelectorAll('[data-session-id]')].find((node) => node.textContent!.includes(name))!;
    return [row.getAttribute('aria-label'), (row.getAttribute('aria-describedby') ?? '').split(' ').some((id) => /-(state|mark)$/.test(id)), row.hasAttribute('aria-describedby') === row.hasAttribute('title')];
  });
  assert.deepEqual(heard, [['reviewer · Session a · attend ta réponse', false, true], ['Session b · Non partagée', false, true]]);
});

test('nine portfolios begin folded, and what the person opens stays open', async (t) => {
  const f = page(t, [...fleet.desk, ...fleet.away]);
  assert.deepEqual([f.portfolios().length, f.sessions().length], [10, 0]);
  await f.unfold();
  assert.equal(f.sessions().length, 70);
  const small = page(t, [at('a', 0, 1), at('b', 1, 1)]);
  small.line('Portefeuille 1').click();
  small.change(at('b', 1, 1, { workStatus: 'idle' }));
  assert.deepEqual(small.sessions(), ['Session b']);
  small.away();
  assert.deepEqual(small.sessions(), ['Session b']);
});

test('the highlight stays on the open session, or on the folded line above it', (t) => {
  const waits = { summary: { activity: 'waiting_human' } };
  const f = page(t, [at('a', 0, 1, waits), at('b', 1, 1, waits), at('c', 1, 2)]);
  const asks = [...f.root.querySelectorAll<HTMLButtonElement>('.remote-request')];
  assert.deepEqual([f.sessions(), asks.length, f.current()], [[], 2, []]);
  asks[1].click();
  assert.deepEqual([f.sessions(), f.current()], [['Session b', 'Session c'], ['Session b']]);
  f.line('Portefeuille 0').click();
  assert.deepEqual(f.current(), ['Session b']);
  f.line('Portefeuille 1').click();
  assert.deepEqual(f.current(), ['Portefeuille 1, une session attend ta réponse']);
  assert.equal(f.root.querySelector('#conversation')!.hasAttribute('hidden'), false);
});

test('a session that is not shared keeps its place, says so, and neither opens nor waits', (t) => {
  const f = page(t, [at('a', 0, 1), at('b', 0, 1, { operable: false, excluded: true, workStatus: 'waiting', summary: { activity: 'waiting_human' } })]);
  assert.deepEqual(f.sessions(), ['Session a', 'Session b']);
  const row = button(f.root, 'Session b');
  assert.deepEqual([row.closest<HTMLElement>('[title]')!.title.split('\n')[1], row.querySelector('.remote-mark')!.textContent], ['Non partagée', 'Non partagée']);
  row.click();
  f.line('Portefeuille 0').click();
  assert.equal(f.root.querySelector('.groupLine .st-paneSign'), null);
  assert.equal(f.socket.sent.some(({ t }) => t === 'term.open'), false);
  assert.equal(f.root.querySelector('.remote-request'), null);
});

test('conversations that cannot be read are counted while everything is folded, and marked on their rows', async (t) => {
  const blind = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => at('v' + n, n % 3, n, { cliHost: 'vibe', canRead: false, workStatus: 'unknown' }));
  blind[8] = at('v9', 0, 9, { cliHost: 'claude', canSend: true });
  const f = page(t, [...blind, at('open', 0, 1, { cliHost: 'vibe' }), at('own', 0, 1, { canRead: false, operable: false, excluded: true }),
    at('over', 1, 1, { canRead: false, summary: { activity: 'finished' } })]);
  const marks = () => [...f.root.querySelectorAll('.remote-mark')].map((node) => node.textContent).sort();
  assert.equal(f.root.textContent!.split(says('sessions.unreadableMany').replace('{count}', '8')).length, 2, 'once');
  assert.deepEqual(marks(), []);
  await f.unfold();
  assert.deepEqual(marks(), ['Lecture non confirmée', ...Array(8).fill('Non lisible'), 'Non partagée']);
  const first = button(f.root, 'Session v1');
  assert.equal(first.getAttribute('aria-disabled'), null);
  first.click();
  assert.equal(f.socket.sent.filter(({ t }) => t === 'term.open').length, 1);
});

test('the open session stays in sight when portfolios arrive, and once a search that found it is cleared', async (t) => {
  const plain = ['a', 'b'].map((sid) => ({ ...work, sid, name: 'Session ' + sid }));
  const f = page(t, plain);
  button(f.root, 'Session a').click();
  for (const [index, { sid }] of plain.entries()) f.change(at(sid, index, 1));
  f.change(at('c', 2, 1));
  assert.ok(f.sessions().includes('Session a'));
  assert.equal(f.sessions().includes('Session c'), false);
  await f.search('session c');
  button(f.root, 'Session c').click();
  await f.search('');
  assert.ok(f.sessions().includes('Session c'));
});

test('a reload keeps the open portfolios and « Inactifs », by their identifiers alone', async (t) => {
  const rows = [at('a', 0, 1, { summary: { activity: 'idle' } }), at('b', 1, 1), at('c', 2, 1)];
  const f = page(t, rows);
  f.line('Portefeuille 1').click();
  f.root.querySelector<HTMLInputElement>('.inactive input, .inactive [role=switch]')!.click();
  const stored = f.window.localStorage.getItem('sentropic.remote.pane.view')!;
  assert.deepEqual(JSON.parse(stored), { open: ['P1'], inactive: false });
  const again = page(t, rows, stored);
  assert.deepEqual(again.sessions(), ['Session b']);
  assert.deepEqual(again.portfolios(), ['Portefeuille 1', 'Portefeuille 2']);
  assert.deepEqual(page(t, rows, 'broken').sessions(), []);
});

test('« Inactifs » off keeps the open session and the idle parent of one that works, and hides what is not shared', async (t) => {
  const f = page(t, [at('a', 0, 1, { summary: { activity: 'idle' } }), at('b', 0, 1, { parentSid: 'a' }), at('c', 0, 1, { summary: { activity: 'idle' } }),
    at('d', 0, 1, { summary: { activity: 'idle' } }), at('e', 0, 1, { operable: false, excluded: true, workStatus: 'unknown' })]);
  button(f.root, 'Session c').click();
  f.root.querySelector<HTMLInputElement>('.inactive input, .inactive [role=switch]')!.click();
  assert.deepEqual(f.sessions(), ['Session a', 'Session b', 'Session c']);
  await f.search('introuvable');
  assert.ok(f.root.textContent!.includes(says('pane.noActive')));
});

test('a request, an open session and its title say where they are on the workstation', async (t) => {
  const f = page(t, [at('a', 0, 1, { canRead: false, canSend: false, summary: { activity: 'waiting_human' } }), at('b', 1, 1)]);
  const request = f.root.querySelector<HTMLButtonElement>('.remote-request')!;
  assert.equal(request.querySelector('small')!.textContent, 'Portefeuille 0 › depot-1');
  request.click();
  assert.equal(f.root.querySelector<HTMLElement>('.remote-name')!.title, 'Session a\nPortefeuille 0 › depot-1');
});

test('without a portfolio the list keeps the order and the heading of today', (t) => {
  const f = page(t, [{ ...work, sid: 'a', name: 'Un', workspaceLabel: 'zeste' }, { ...work, sid: 'b', name: 'Deux', workspaceLabel: 'ananas' }]);
  assert.deepEqual([f.portfolios(), f.repositories()], [[says('pane.shared')], ['zeste', 'ananas']]);
});

test('a folded repository says what waits below and a folded portfolio counts the conductor', async (t) => {
  const f = page(t, [at('a', 0, 1, { role: 'conductor', summary: { activity: 'waiting_human' } }), at('d', 0, 1, { parentSid: 'a', role: 'reviewer' }),
    at('b', 0, 1, { parentSid: 'd', summary: { activity: 'waiting_human' } }), at('c', 1, 2, { workStatus: 'blocked' })]);
  await f.unfold();
  const signs = () => [...f.root.querySelectorAll('.groupLine .st-paneSign, [data-below]')].map((node) => node.getAttribute('data-sign') ?? node.getAttribute('data-below'));
  const ownSign = f.line('depot-1').querySelector('.st-chatSessionList__sign');
  assert.ok(ownSign);
  assert.deepEqual(signs(), []);
  const fold = (name: string) => f.root.querySelector<HTMLButtonElement>(`button[aria-label="${says('pane.collapse')} ${name}"]`)!.click();
  fold('depot-1');
  assert.equal(f.line('depot-1').querySelector('.st-chatSessionList__sign'), ownSign);
  fold('Portefeuille 1');
  assert.deepEqual(signs(), ['awaiting', 'blocking']);
  const said = () => [...f.root.querySelectorAll('.groupLine .group')].map((node) => node.getAttribute('aria-label'));
  assert.deepEqual(said(), ['Portefeuille 0', 'depot-1 · Session a · attend ta réponse, une session attend ta réponse', 'Portefeuille 1, une session n’avance plus']);
  f.change(at('d', 0, 1, { parentSid: 'a', role: 'reviewer', summary: { activity: 'waiting_human' } }));
  f.line('Portefeuille 0').click();
  assert.deepEqual(said()[0], 'Portefeuille 0, 3 sessions attendent ta réponse');
  f.line('Portefeuille 0').click();
  assert.deepEqual(said()[0], 'Portefeuille 0', 'an open line leaves it to its rows');
});

test('a folded line counts every session that its sign stands for, also those that a search leaves out', async (t) => {
  const asks = { summary: { activity: 'waiting_human' } } as const;
  const f = page(t, [at('a', 0, 1, asks), at('b', 0, 1, asks), at('z', 0, 1)]);
  await f.search('session z');
  assert.equal(f.sessions().length, 1);
  button(f.root, 'Replier depot-1').click();
  const line = f.root.querySelector('.groupLine .group[aria-label^="depot-1"]')!;
  assert.equal(line.getAttribute('aria-label'), 'depot-1 · Pas de conductor, 2 sessions attendent ta réponse');
});

test('the search finds a portfolio, a repository, a role and a tool, without case or accents, in seventy sessions', async (t) => {
  const all = [...fleet.desk, ...fleet.away];
  const f = page(t, all);
  f.line('Atelier Boréal').click();
  const folds = f.sessions().length;
  /** Every session that fits is there, and any other one is above or below it. */
  async function finds(text: string, portfolios: number, fits: (row: SessionRow) => boolean) {
    await f.search(text);
    const wanted = all.filter(fits);
    const known = new Set(wanted.flatMap(({ sid, parentSid }) => [sid, parentSid]));
    const near = all.filter(({ sid, parentSid }) => known.has(sid) || known.has(parentSid));
    const shown = f.sessions();
    assert.ok(wanted.length > 0 && shown.length >= wanted.length && shown.length <= near.length, `${text}: ${shown.length} of ${wanted.length}`);
    for (const { role, workspaceLabel, name } of wanted) {
      const label = role === 'conductor' ? workspaceLabel! : name!.slice(0, 60);
      assert.ok(shown.some((title) => title.startsWith(label)), label);
    }
    if (portfolios) assert.equal(f.portfolios().length, portfolios);
  }
  await finds('atelier boreal', 1, ({ portfolioName }) => portfolioName === 'Atelier Boréal');
  await finds('phare codex', 1, ({ portfolioName, cliHost }) => cliHost === 'codex' && portfolioName === 'Mystères du phare');
  await finds('VIBE', 0, ({ cliHost }) => cliHost === 'vibe');
  await finds('conductor', 0, ({ role, operable, summary }) => role === 'conductor' && operable && summary?.activity !== 'finished');
  await f.search('introuvable');
  assert.equal(f.sessions().length, 0);
  await f.search('');
  assert.equal(f.sessions().length, folds, 'the folds of before are back');
});

for (const [locale, state] of [['fr', 'session ouverte'], ['en', 'session open']] as const) {
  test(`the repository opens a nested conductor and labels it in ${locale}`, (t) => {
    const f = page(t, [
      at('a', 0, 1), at('b', 0, 1, { role: 'conductor', parentSid: 'a', cliHost: 'codex' }),
      at('c', 0, 1, { parentSid: 'b' }),
    ], undefined, locale);
    const name = f.line('depot-1');
    const arrow = name.parentElement!.querySelector<HTMLButtonElement>('.disclose')!;
    assert.deepEqual(f.sessions(), ['depot-1', 'Session a', 'Session c']);
    assert.equal(name.dataset.tool, '1');
    assert.ok(name.querySelector('.st-chatSessionList__sign'));
    assert.equal(name.getAttribute('aria-label'), `depot-1 · Session b · ${state}`);
    assert.equal(name.closest<HTMLElement>('[title]')!.title, `Session b\n${state}`);
    arrow.click();
    assert.deepEqual(f.sessions(), ['depot-1']);
    assert.equal(f.socket.sent.some(({ t }) => t === 'term.open'), false);
    name.click();
    assert.deepEqual(f.current(), ['depot-1']);
    assert.equal(arrow.getAttribute('aria-expanded'), 'false');
    assert.ok(f.socket.sent.some(({ t, sid }) => t === 'term.open' && sid === 'b'));
  });
}

test('the repository line opens the conductor after it starts a new conversation', t => {
  const lead = at(work.sid, 0, 1, {
    role: 'conductor', name: undefined, summary: { name: 'First conversation' },
  });
  const f = page(t, [lead], undefined, 'en');
  assert.match(f.line('depot-1').getAttribute('aria-label')!, /First conversation/);

  f.change(
    { ...lead, summary: { name: 'New conversation' } },
    at('old-conversation', 0, 1, { name: 'First conversation' }),
  );
  const repository = f.line('depot-1');
  assert.match(repository.getAttribute('aria-label')!, /^depot-1 · New conversation/);
  assert.equal(f.socket.sent.some(frame => frame.t === 'term.open'), false);
  repository.click();
  assert.deepEqual(f.socket.sent.flatMap(frame => frame.t === 'term.open' ? [[frame.sid, frame.mode]] : []),
    [[lead.sid, 'observe']]);
  assert.deepEqual(f.current(), ['depot-1']);
});

test('unavailable and disputed conductors keep their session rows without a role label', (t) => {
  const lead = { role: 'conductor' };
  const f = page(t, [
    at('a', 0, 1, { ...lead, name: 'depot-1', excluded: true, operable: false }), at('b', 0, 2),
    at('c', 0, 3, lead), at('d', 0, 3, lead),
    at('e', 0, 4), at('g', 0, 4, { ...lead, workspaceLabel: undefined }),
  ]);
  const name = f.line('depot-1');
  assert.ok(name.parentElement!.querySelector('.disclose'));
  assert.equal(name.getAttribute('aria-label'), 'depot-1 · Pas de conductor');
  assert.equal(name.dataset.tool, undefined);
  name.click();
  assert.equal(f.socket.sent.some(({ t }) => t === 'term.open'), false);
  assert.deepEqual(f.sessions(), ['depot-1', 'Session b', 'Session c', 'Session d', 'Session e', 'Session g']);
  assert.doesNotMatch([...f.root.querySelectorAll('.st-agentRow__role')].map(node => node.textContent).join(' '), /conductor/i);
});

test('the repository waits locally, preserves the draft and opens the conductor when the role arrives', async t => {
  const a = at('a', 0, 1, { role: 'reviewer' });
  const b = at('b', 0, 1);
  const f = page(t, [a, b]);
  const panel = f.root.querySelector<HTMLElement>('[slot=empty]')!;
  const opens = () => f.socket.sent.flatMap(record => record.t === 'term.open' ? [record.sid] : []);
  button(f.root, 'reviewer · Session a').click();
  const field = f.root.querySelector<HTMLTextAreaElement>('#conversation textarea')!;
  field.value = 'Draft for the reviewer';
  field.dispatchEvent(new f.window.Event('input', { bubbles: true }) as unknown as Event);
  f.line('depot-1').click();
  assert.deepEqual(f.current(), ['depot-1']);
  assert.deepEqual(opens(), ['a']);
  assert.equal(panel.querySelector('p')?.textContent, says('repository.unknown'));
  assert.equal(panel.querySelector('h2'), f.root.ownerDocument.activeElement);

  f.change({ ...b, role: 'conductor' });
  await f.window.happyDOM.waitUntilComplete();
  assert.equal(panel.hidden, true);
  assert.deepEqual(opens(), ['a', 'b']);
  button(f.root, 'reviewer · Session a').click();
  assert.equal(f.root.querySelector<HTMLTextAreaElement>('#conversation textarea')?.value, 'Draft for the reviewer');
});

test('roles missing, disputed roles and an absent workstation only offer actions that are available', t => {
  const a = at('a', 0, 1);
  const b = at('b', 0, 1);
  const f = page(t, [a, b], undefined, 'en');
  const panel = f.root.querySelector<HTMLElement>('[slot=empty]')!;
  const before = f.socket.sent.length;
  f.line('depot-1').click();
  assert.equal(f.socket.sent.length, before);
  assert.equal(panel.querySelector('p')?.textContent, messages['repository.roles'].en);

  f.change({ ...a, role: 'conductor' }, { ...b, role: 'conductor' });
  assert.equal(panel.querySelector('p')?.textContent, messages['repository.disputed'].en);
  assert.deepEqual([...panel.querySelectorAll('button')].map(node => node.textContent?.trim()), ['Session a', 'Session b']);
  assert.equal(f.socket.sent.some(({ t }) => t === 'term.open'), false);
  button(panel, 'Session b').click();
  assert.equal(f.socket.sent.filter(({ t }) => t === 'term.open').at(-1)?.sid, 'b');

  f.away();
  f.line('depot-1').click();
  assert.equal(panel.querySelector('p')?.textContent, messages['repository.away'].en);
  assert.equal(panel.querySelector('button'), null);
  assert.equal(f.socket.sent.filter(({ t }) => t === 'term.open').length, 1);
});

test('the repository panel never shows a command or a copy button in its four states', t => {
  const a = at('a', 0, 1);
  const b = at('b', 0, 1);
  const f = page(t, [a, b]);
  const panel = f.root.querySelector<HTMLElement>('[slot=empty]')!;
  const check = (message: string) => {
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector('p')?.textContent, message);
    assert.equal(panel.querySelector('code, pre'), null);
    assert.doesNotMatch(panel.textContent!, /Copier/);
  };

  f.line('depot-1').click();
  check('Ton poste n’a pas encore donné les rôles.');
  f.change({ ...a, role: 'reviewer' });
  check('Aucun conductor partagé pour ce dépôt.');
  f.change({ ...a, role: 'conductor' }, { ...b, role: 'conductor' });
  check(says('repository.disputed'));
  f.away();
  check(says('repository.away'));
});

test('a conductor arriving after the user opens another session leaves that conversation in place', t => {
  const a = at('a', 0, 1);
  const f = page(t, [a, at('b', 0, 2)]);
  f.line('depot-1').click();
  button(f.root, 'Session b').click();
  f.change({ ...a, role: 'conductor' });
  assert.deepEqual(f.current(), ['Session b']);
  assert.deepEqual(f.socket.sent.flatMap(record => record.t === 'term.open' ? [record.sid] : []), ['b']);
});

test('the selected repository keeps waiting through a gap in its shared sessions', t => {
  const member = at('a', 0, 1);
  const f = page(t, [member]);
  f.line('depot-1').click();
  f.remove(member.sid);
  assert.deepEqual(f.repositories(), []);
  assert.equal(f.root.querySelector('[slot=empty]:not([hidden]) h2')?.textContent, 'depot-1');
  f.change(at('b', 0, 1, { role: 'conductor' }));
  assert.deepEqual(f.current(), ['depot-1']);
  assert.deepEqual(f.socket.sent.flatMap(record => record.t === 'term.open' ? [record.sid] : []), ['b']);
});

test('pressing an away repository never queues a conversation for the workstation’s return', t => {
  const lead = at('a', 0, 1, { role: 'conductor' });
  const f = page(t, [lead]);
  f.away();
  f.line('depot-1').click();
  f.returns(lead);
  assert.equal(f.socket.sent.some(record => record.t === 'term.open'), false);
  f.line('depot-1').click();
  assert.deepEqual(f.socket.sent.flatMap(record => record.t === 'term.open' ? [record.sid] : []), ['a']);
});

test('moving the seat keeps the repository, its fold and focus while the open session returns below', async (t) => {
  const a = at('a', 0, 1, { role: 'conductor' });
  const b = at('b', 0, 1, { cliHost: 'muse' });
  const f = page(t, [a, b]);
  const before = f.line('depot-1');
  const line = before.closest('li')!;
  before.click();
  line.querySelector<HTMLButtonElement>('.disclose')!.click();
  before.focus();
  f.change({ ...a, role: undefined }, { ...b, role: 'conductor' });
  await f.window.happyDOM.waitUntilComplete();
  const after = f.line('depot-1');
  assert.notEqual(after, before);
  assert.equal(after.closest('li'), line);
  assert.equal(f.root.ownerDocument.activeElement, after);
  assert.equal(line.querySelector('.disclose')!.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(f.current(), ['depot-1']);
  line.querySelector<HTMLButtonElement>('.disclose')!.click();
  assert.deepEqual(f.current(), ['Session a']);
  assert.equal(f.socket.sent.filter(({ t }) => t === 'term.open').length, 1);
});

test('repository search inherits its name and keeps a matching child under an idle conductor', async (t) => {
  const lead = at('a', 0, 1, { role: 'conductor', name: 'Session corail', cliHost: 'muse', workStatus: 'idle' });
  const child = at('b', 0, 1, { name: 'Session galet' });
  const f = page(t, [lead, child, at('c', 0, 2, { role: 'conductor', workStatus: 'idle' })]);
  for (const [query, shown] of [
    ['depot-1', ['depot-1', 'Session galet']], ['session corail', ['depot-1']], ['muse', ['depot-1']],
    ['conductor', ['depot-1', 'depot-2']], ['session galet', ['depot-1', 'Session galet']],
  ] as const) {
    await f.search(query);
    assert.deepEqual(f.sessions(), shown, query);
  }
  await f.search('');
  f.root.querySelector<HTMLElement>('.inactive input, .inactive [role=switch]')!.click();
  assert.deepEqual(f.sessions(), ['depot-1', 'Session galet']);
  f.line('depot-1').click();
  await f.search('session corail');
  assert.deepEqual(f.sessions(), ['depot-1']);
});
