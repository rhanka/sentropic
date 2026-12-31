import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('tag-without-rule-is-text: only the last complete, unquoted tag of a live source rule is actionable', async () => {
  const checked = await onPage('', ['../../../packages/llm-mesh/src/sessions/tags'], () => {
    const rule = { from: 'a', ref: 'example', kinds: ['question'], until: new Date(10).toISOString() };
    const tag = '[[h2a:v1:question ref=example]] ask this [[/h2a]]';
    const parse = (text, state = 'complete', from = 'a', rules = [rule], now = 0) =>
      !!fixture.findDriveTag({ role: 'assistant', state, text }, from, rules, now);
    return [parse(tag), parse(tag + '\n\n' + tag), parse(tag, 'doubtful'), parse(tag, 'complete', 'b'),
      parse(tag, 'complete', 'a', []), parse(tag, 'complete', 'a', [rule], 10), parse(`> ${tag}`),
      parse('```js\n' + tag), parse('```js\n' + tag + '\n```'), parse('    ' + tag),
      parse(`<blockquote>\n${tag}`), parse(tag + '\ntext'), parse(tag.replace('ask this', 'a'.repeat(4_001)))];
  });
  assert.deepEqual(Array.from(checked), [true, true, false, false, false, false, false, false, false, false, false, false, false]);
});

test('work-rule-starts-as-ask: the worker defaults a work destination to approval', async () => {
  const result = await onPage('', ['../../../packages/llm-mesh/src/sessions/rules'], () => {
    const options = { from: 'a', to: 'b', mode: 'send', returnAnswer: false, kinds: ['question'] };
    const rule = fixture.makeDriveRule(options, { id: 'b', accountKind: 'work' }, 'token', 0);
    return [rule.mode, rule.maxPerDay, Date.parse(rule.until)];
  });
  assert.deepEqual(Array.from(result), ['ask', 10, 7 * 86_400_000]);
});

test('rule-limits-hold: same target, expiry, daily and automatic limits gate the request', async () => {
  const result = await onPage('', ['../../../packages/llm-mesh/src/sessions/rules'], () => {
    const make = options => fixture.makeDriveRule({ from: 'a', to: 'b', mode: 'send', returnAnswer: false,
      kinds: ['question'], ...options }, { id: 'b', accountKind: 'personal' }, 'token', 0);
    const rule = make({ maxPerDay: 2, days: 1 });
    return [fixture.ruleDecision(rule, 1, 2, 0, false), fixture.ruleDecision(rule, 2, 2, 0, true),
      fixture.ruleDecision(rule, 1, 3, 0, false), fixture.ruleDecision(rule, 1, 3, 0, true),
      fixture.ruleDecision(rule, 0, 0, 86_400_000, true),
      ...[{ to: 'c' }, { days: 31 }, { maxPerDay: 51 }].map(input => { try { make(input); return false; } catch { return true; } })];
  });
  assert.deepEqual(Array.from(result), [3, 'limit', 'ask', 1, 'expired', true, true, true]);
});

test('rule reservations are durable and an interrupted reservation cannot send again', async () => {
  const result = await onPage('', ['store/drive'], async () => {
    const store = fixture.createDriveStore(() => 1);
    const empty = (await store.read()).rules.length;
    await store.change(state => state.rules.push({ id: 'r', mode: 'send', maxPerDay: 50, until: new Date(20).toISOString() }));
    const enqueue = id => store.enqueue({ id, ruleId: 'r', text: 'message', phase: 'queued', observedAt: 1 });
    const hops = [];
    for (const id of ['1', '2', '3', '4']) {
      await enqueue(id);
      const reservation = await store.reserve(id, false, []);
      hops.push(reservation?.hop ?? 'ask');
      if (reservation) await store.settle(id, 'sent');
    }
    const approved = (await store.reserve('4', true, [])).hop;
    const recovered = fixture.createDriveStore(() => 2);
    const state = await recovered.read();
    return [empty, ...hops, approved, state.proposals.at(-1).phase, state.proposals.at(-1).text,
      !!await recovered.reserve('4', true, []), await enqueue('4')];
  }, () => {
    let value;
    window.chrome = { storage: { local: {
      get: async () => value ? JSON.parse(value) : {},
      set: async items => { value = JSON.stringify(items); },
    } } };
    Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => run() } });
  });
  assert.deepEqual(Array.from(result), [0, 1, 2, 3, 'ask', 1, 'uncertain', '', false, false]);
});

test('rule-limits-hold: returned answers require their own rule and secrets are hidden', async () => {
  const result = await onPage('', ['worker/drive-message'], () => {
    const until = new Date(10).toISOString();
    const outward = { id: 'out', from: 'a', to: 'b', kinds: ['question'], returnAnswer: true, until };
    const inward = { id: 'back', from: 'b', to: 'a', kinds: ['result'], until };
    const unrelated = { ...inward, id: 'other', to: 'c' };
    const state = { rules: [outward, unrelated], proposals: [{ ruleId: 'out', phase: 'sent', replyTo: 'reply' }] };
    const turn = { role: 'assistant', state: 'complete', text: 'password: synthetic secret\nThe result.' };
    const other = fixture.driveCandidate(state, turn, 'b', 'reply', 0);
    state.rules.push(inward);
    const returned = fixture.driveCandidate(state, turn, 'b', 'reply', 0);
    return [!!other, returned.rule.id, returned.text, !!fixture.driveCandidate(state, turn, 'b', 'another', 0)];
  });
  assert.deepEqual(Array.from(result), [false, 'back', 'password: [masked]\nThe result.', false]);
});

test('a work rule refuses automatic mode and even a stored automatic rule needs approval', async () => {
  const result = await onPage('', ['worker/drive', 'store/drive'], async () => {
    const records = [{ id: 'a', name: 'Source', provider: 'chatgpt-web', accountKind: 'personal', address: 'https://chatgpt.com/c/test' },
      { id: 'b', name: 'Target', provider: 'gemini-web', accountKind: 'work', address: 'https://gemini.google.com/app/12345678' }];
    const list = async () => records;
    const deliveries = [];
    let answer;
    let unchanged = false;
    const checked = [];
    const send = async (target, request) => {
      deliveries.push([target.id, request.origin, await drive.maySend(target, request), request.text.includes('safe message')]);
      return { inputId: request.inputId, disposition: 'applied' };
    };
    const drive = fixture.createDrive({ list, get: async () => ({ page: { cursor: 'question', turns: [answer] } }),
      unconfirmed: async () => undefined }, async () => {}, send, async (_record, watchId) => {
      checked.push(watchId);
      return unchanged;
    });
    const rule = await drive.add({ from: 'a', to: 'b', kinds: ['question'], mode: 'send', returnAnswer: false });
    const change = await drive.mode(rule.id, 'send').then(() => 'changed', error => error.message);
    if (change !== 'rule') return [rule.mode, change];
    await fixture.createDriveStore().change(state => { state.rules[0].mode = 'send'; });
    answer = { key: 'answer', role: 'assistant', state: 'complete', text: `[[h2a:v1:question ref=${rule.ref}]] safe message [[/h2a]]` };
    const follow = { id: 'a', cursor: 'question', watchId: 'test-watch', rules: [rule.id] };
    await drive.complete(follow, 'answer', answer.text, new AbortController().signal);
    const staleProposals = (await drive.snapshot()).proposals.length;
    unchanged = true;
    await drive.complete(follow, 'answer', answer.text, new AbortController().signal);
    const proposal = (await drive.snapshot()).proposals[0];
    const before = deliveries.length;
    await drive.approve(proposal.id);
    await drive.approve(proposal.id);
    return [rule.mode, change, checked, staleProposals, proposal.phase, before, deliveries.length, ...deliveries[0].slice(0, 1),
      deliveries[0][1].from, ...deliveries[0].slice(2)];
  }, () => {
    let saved = JSON.stringify({ grants: { 'https://chatgpt.com/*': Date.now() + 60_000, 'https://gemini.google.com/*': Date.now() + 60_000 } });
    window.chrome = { permissions: { contains: async () => true }, storage: { session: { set: async () => {} }, local: {
      get: async () => JSON.parse(saved), set: async value => { saved = JSON.stringify({ ...JSON.parse(saved), ...value }); },
    } } };
    Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => run() } });
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), ['ask', 'rule', ['test-watch', 'test-watch'], 0, 'ask', 0, 1, 'b', 'a', true, true]);
});

test('removing a conversation through the panel removes its rules and proposals in both directions', async () => {
  const result = await onPage('', ['worker/drive', 'worker/panel', 'store/drive'], async () => {
    const drive = fixture.createDrive({}, async () => {}, async () => {}, async () => false);
    const store = fixture.createDriveStore();
    await store.change(state => {
      state.rules = [{ id: 'out', from: 'a', to: 'b' }, { id: 'in', from: 'c', to: 'a' }, { id: 'keep', from: 'b', to: 'c' }];
      state.proposals = state.rules.map(({ id }) => ({ id, ruleId: id, observedAt: Date.now(), phase: 'ask' }));
    });
    const removed = [];
    fixture.attachPanel({}, { remove: async id => removed.push(id) }, {}, {}, drive, () => ({}),
      { stop: (_id, action) => action() });
    const reply = await new Promise(resolve => window.receive({ type: 'web-sessions:panel', action: 'remove', id: 'a' },
      { id: 'fixture', url: 'chrome-extension://fixture/panel.html' }, resolve));
    const state = await drive.snapshot();
    return [reply.ok, removed, state.rules.map(rule => rule.id), state.proposals.map(proposal => proposal.id)];
  }, () => {
    let storage = '{}';
    window.chrome = { runtime: { id: 'fixture', onConnect: { addListener() {} }, onMessage: { addListener(listener) { window.receive = listener; } } },
      storage: { local: { get: async () => JSON.parse(storage), set: async value => { storage = JSON.stringify(value); } } } };
    Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => run() } });
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [true, ['a'], ['keep'], ['keep']]);
});

test('reading rules sweeps removed conversations and a full store reports a refused forward', async () => {
  const result = await onPage('', ['worker/drive', 'store/drive', 'panel/client'], async () => {
    const records = [{ id: 'a', name: 'Source' }, { id: 'b', name: 'Destination', accountKind: 'personal' }];
    const list = async () => records;
    let page;
    const drive = fixture.createDrive({ list, get: async () => ({ page }) }, async () => {}, async () => {}, async () => true);
    await fixture.createDriveStore().change(state => {
      state.rules.push({ id: 'orphan', from: 'removed', to: 'b' });
      state.proposals.push({ id: 'old', ruleId: 'orphan', observedAt: Date.now(), phase: 'ask' });
    });
    const swept = await drive.snapshot();
    const persisted = await fixture.createDriveStore().read();
    const rule = await drive.add({ from: 'a', to: 'b', kinds: ['question'], mode: 'ask', returnAnswer: false });
    const answer = `[[h2a:v1:question ref=${rule.ref}]] A message. [[/h2a]]`;
    page = { cursor: 'question', turns: [{ key: 'answer', role: 'assistant', state: 'complete', text: answer }] };
    const watch = { id: 'a', cursor: 'question', watchId: 'watch', rules: [rule.id] };
    const signal = new AbortController().signal;
    await drive.failed(watch, 'wrong_session');
    const refused = fixture.reasonText(window.notice);
    window.full = true;
    await drive.complete(watch, 'answer', answer, signal);
    return [swept.rules.length, swept.proposals.length, persisted.rules.length, refused, fixture.reasonText(window.notice)];
  }, () => {
    let drive;
    Object.defineProperty(navigator, 'language', { value: 'fr-FR' });
    Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => run() } });
    window.chrome = { storage: { local: {
      get: async () => ({ drive: drive && JSON.parse(drive) }),
      set: async value => {
        if (window.full) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        drive = JSON.stringify(value.drive);
      },
    }, session: { set: async value => { window.notice = value.ruleNotice; } } } };
  });
  assert.deepEqual(Array.from(result), [0, 0, 0,
    'Une règle n’a pas pu transmettre la réponse.', 'Une règle n’a pas pu transmettre la réponse car votre stockage est plein.']);
});
