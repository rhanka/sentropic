import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { claudePicker, type Screen } from '../src/ui/chat/claude-picker/index.ts';
import type { Action, State } from '../src/ui/chat/claude-picker/contract.ts';
import { empty, fable, fakeClaude, high, ready, sonnet } from './fixtures/ui/claude.ts';

function setup(t: TestContext, response?: (orderId: string) => Promise<Response>) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const state = { view: 'view', epoch: 7, writable: true, inputBusy: false, unsure: false, catchingUp: false };
  const context = { capRevision: 5, blocked: false };
  const source = fakeClaude(state.view);
  let control = 0, changing = false;
  let grant = () => {};
  const posts: { orderId: string; action: Action }[] = [];
  let screen: Screen | undefined;
  const picker = claudePicker({
    source, sid: 'a/b', context: () => context, render(next) { screen = next; },
    terminal: {
      snapshot: () => state, setChanging(value) { changing = value; },
      withControl(run) {
        control++;
        if (state.writable) run();
        else grant = () => { state.writable = true; run(); };
      },
    },
    async fetcher(path, init) {
      const headers = new Headers(init?.headers);
      const orderId = headers.get('Idempotency-Key')!;
      assert.match(orderId, /^7:[0-9a-f-]{36}$/);
      assert.deepEqual([path, init?.method, init?.cache, ...['View', 'Epoch', 'Revision'].map(key => headers.get('X-Remote-' + key))],
        ['/api/v1/chat/sessions/a%2Fb/changes', 'POST', 'no-store', 'view', '7', '5']);
      posts.push({ orderId, action: JSON.parse(String(init?.body)) });
      return response ? response(orderId) : Response.json({ orderId, disposition: 'pending' }, { status: 202 });
    },
  });
  t.after(picker.dispose);
  picker.refresh();
  return { source, state, context, posts, screen: () => screen!, refresh: picker.refresh,
    acquire: () => grant(), control: () => control, changing: () => changing };
}
const next = 'DDDDDDDDDDDDDDDDDDDDDA';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('should show no picker through silence or a null bootstrap and show the first unavailable reading', t => {
  const f = setup(t);
  t.mock.timers.tick(3000);
  assert.equal(f.screen(), undefined);
  f.source.bootstrap(null);
  t.mock.timers.tick(2000);
  assert.equal(f.screen(), undefined);
  f.source.read({ ...empty, availability: 'unavailable', reason: 'no-guard' });
  assert.equal(f.screen().status, 'unavailable');
  assert.equal(f.screen().reason, 'no-guard');
  f.source.read(ready());
  assert.equal(f.screen().selection?.current.model.name, sonnet.name);
  assert.equal(f.control(), 0);
});

test('should keep last settings locked through silence and a new transport reference without a reading', t => {
  const f = setup(t);
  f.source.read(ready());
  const active = f.screen();
  f.source.bootstrap(null);
  for (const view of ['view', '', 'other', 'view']) {
    f.state.view = view;
    f.refresh();
    assert.equal(f.screen().status, 'stale');
    assert.equal(f.screen().locked, true);
    assert.equal(f.screen().selection, undefined);
    assert.deepEqual(f.screen().retained?.current, ready().current);
    active.choose({ level: high.token });
    f.screen().choose({ inspect: true });
    f.screen().choose({ level: high.token });
  }
  assert.equal(f.control(), 0);
  assert.deepEqual(f.posts, []);
  f.source.read(ready(next));
  assert.equal(f.screen().selection?.revision, next);
  assert.equal(f.screen().locked, false);
});

test('an observer cancels without control and consent never survives expiry during acquisition', t => {
  const f = setup(t);
  f.state.writable = false;
  f.source.read(ready(), false);
  f.screen().choose({ model: fable.id });
  const warning = f.screen().warning!;
  warning.decide();
  warning.decide(true);
  assert.equal(f.control(), 0);
  f.screen().choose({ model: fable.id });
  f.screen().warning!.decide(false);
  assert.equal(f.control(), 1);
  t.mock.timers.tick(30_000);
  f.acquire();
  assert.equal(f.screen().selection, undefined);
  assert.deepEqual(f.posts, []);
});

test('only the chosen model goes out, the last measurement stays until proof, a late 202 changes nothing', async t => {
  for (const allowReread of [true, false]) {
    const f = setup(t);
    const { revision } = ready();
    f.source.read(ready());
    f.screen().choose({ model: fable.id });
    f.screen().warning!.decide(allowReread);
    assert.equal(f.screen().subject, 'model');
    assert.equal(f.changing(), true);
    assert.equal(f.screen().selection!.current.model.name, sonnet.name);
    assert.deepEqual(f.posts.map(p => p.action), [{ revision, model: fable.id, allowReread }]);
    const proof = ready(next, fable, null);
    f.source.result({ orderId: f.posts[0].orderId, disposition: 'applied', revision: next, current: proof.current });
    assert.equal(f.screen().status, 'pending');
    f.source.read(proof);
    await flush();
    assert.equal(f.screen().status, 'applied');
    assert.equal(f.screen().subject, 'model');
    assert.equal(f.changing(), false);
    assert.equal(f.screen().selection!.current.level, null);
    assert.equal(f.screen().selection!.current.model.name, fable.name);
    t.mock.timers.reset();
  }
});

test('only a different level of the current model is allowed and a busy refusal ends the order once', async t => {
  const f = setup(t);
  f.source.read(ready());
  for (const level of ['max', 'medium', 'high', 'high']) f.screen().choose({ level });
  await flush();
  assert.deepEqual(f.posts.map(p => p.action), [{ revision: ready().revision, level: high.token }]);
  const { orderId } = f.posts[0];
  f.source.result({ orderId, disposition: 'refused', reason: 'busy' });
  assert.equal(f.screen().reason, 'busy');
  assert.equal(f.changing(), false);
  f.source.result({ orderId, disposition: 'uncertain', reason: 'lost-link' });
  assert.equal(f.screen().status, 'refused');
  assert.equal(f.screen().subject, 'effort');
  assert.equal(f.posts.length, 1);
});

test('a lost response hides all choices until an explicit inspection has both proofs in the same view', async t => {
  const f = setup(t, async orderId => {
    if (f.posts.length === 1) throw new Error('offline');
    return Response.json({ orderId, disposition: 'pending' }, { status: 202 });
  });
  f.source.read(ready());
  f.screen().choose({ level: high.token });
  await flush();
  assert.equal(f.screen().status, 'uncertain');
  assert.equal(f.screen().recoverySubject, 'effort');
  f.source.read(ready(next));
  assert.equal(f.screen().recoverySubject, 'effort');
  assert.equal(f.screen().selection, undefined);
  f.screen().choose({ model: fable.id });
  assert.equal(f.control(), 1);
  f.screen().choose({ inspect: true });
  const [lost, check] = f.posts;
  assert.deepEqual(check.action, { inspect: true });
  assert.notEqual(check.orderId, lost.orderId);
  const proof = ready('EEEEEEEEEEEEEEEEEEEEEA', sonnet, high);
  const { current, revision } = proof;
  f.source.result({ orderId: lost.orderId, disposition: 'applied', current, revision });
  assert.equal(f.screen().status, 'pending');
  assert.equal(f.screen().subject, 'inspect');
  assert.equal(f.screen().recoverySubject, 'effort');
  f.source.bootstrap(proof, [{ orderId: check.orderId, disposition: 'inspected', current, revision }]);
  assert.deepEqual(f.screen().selection?.current, current);
  assert.equal(f.screen().recover, false);
  assert.equal(f.screen().recoverySubject, undefined);
  assert.equal(f.changing(), false);
  assert.equal(f.posts.length, 2);
});

test('a malformed success, a lost grant or a 30 second timeout is final even after a late success', t => {
  for (const cause of ['control', 'timeout', 'mismatch']) {
    const f = setup(t);
    f.source.read(ready());
    f.screen().choose({ level: high.token });
    const { orderId } = f.posts[0];
    if (cause === 'control') {
      f.state.writable = false;
      f.refresh();
    } else if (cause === 'timeout') t.mock.timers.tick(30_000);
    else f.source.result({ orderId, disposition: 'applied', revision: next, current: ready().current });
    assert.equal(f.screen().status, 'uncertain');
    const proof = ready(next, sonnet, high);
    f.source.read(proof);
    f.source.result({ orderId, disposition: 'applied', revision: next, current: proof.current });
    assert.equal(f.screen().recover, true);
    assert.equal(f.screen().selection, undefined);
    assert.equal(f.posts.length, 1);
    t.mock.timers.reset();
  }
});

test('a busy input, unfinished conversation or changed capability at grant cannot send a change', t => {
  const f = setup(t);
  f.source.read(ready());
  for (const field of ['catchingUp', 'inputBusy', 'unsure'] as const) {
    f.state[field] = true;
    f.screen().choose({ level: high.token });
    f.state[field] = false;
  }
  f.context.blocked = true;
  f.screen().choose({ inspect: true });
  assert.equal(f.control(), 0);
  f.context.blocked = false;
  f.state.writable = false;
  f.screen().choose({ level: high.token });
  f.context.capRevision++;
  f.acquire();
  assert.deepEqual(f.posts, []);
  assert.equal(f.screen().status, 'refused');
});

test('a replacement transport reference keeps uncertainty without inheriting a pending inspection', t => {
  const f = setup(t);
  f.source.read({ ...empty, availability: 'inspect', reason: null });
  f.screen().choose({ inspect: true });
  f.state.view = 'other';
  f.refresh();
  f.source.read(ready());
  assert.equal(f.screen().recover, true);
  assert.equal(f.screen().status, 'uncertain');
  assert.equal(f.screen().recoverySubject, 'inspect');
  assert.equal(f.screen().locked, true);
  assert.equal(f.changing(), false);
  assert.deepEqual(f.posts.map(p => p.action), [{ inspect: true }]);
});

test('a rejected stale revision stays discarded across a control update', async t => {
  const f = setup(t, async () => Response.json({ reason: 'stale' }, { status: 409 }));
  f.source.read(ready());
  f.screen().choose({ level: high.token });
  await flush();
  f.source.read(ready(), false);
  assert.equal(f.screen().reason, 'stale');
  assert.deepEqual(f.screen().retained?.current, ready().current);
  assert.equal(f.screen().selection, undefined);
  assert.equal(f.screen().inspect, true);
  f.source.read(ready(next));
  assert.equal(f.screen().selection?.revision, next);
  assert.equal(f.screen().status, 'ready');
  assert.equal(f.screen().reason, undefined);
});

test('after a refusal the next block explains what currently prevents the change', t => {
  const f = setup(t);
  f.source.read(ready());
  f.screen().choose({ level: high.token });
  f.source.result({ orderId: f.posts[0].orderId, disposition: 'refused', reason: 'deadline' });
  assert.equal(f.screen().reason, 'deadline');
  f.source.read({ ...empty, availability: 'busy', reason: 'card' });
  assert.equal(f.screen().status, 'busy');
  assert.equal(f.screen().reason, 'card');
  assert.equal(f.screen().locked, true);
  f.source.bootstrap(null);
  assert.equal(f.screen().status, 'stale');
  assert.equal(f.screen().reason, 'card');
});

test('should keep a refusal when the next poll repeats the reading', t => {
  const f = setup(t);
  f.source.read(ready());
  f.screen().choose({ level: high.token });
  const card: State = { ...empty, availability: 'busy', reason: 'card' };
  f.source.read(card);
  f.source.result({ orderId: f.posts[0].orderId, disposition: 'refused', reason: 'deadline' });
  assert.equal(f.screen().status, 'refused');
  f.source.read(card);
  assert.equal(f.screen().status, 'refused');
  assert.equal(f.screen().reason, 'deadline');
  f.source.read(ready(next));
  assert.equal(f.screen().status, 'ready');
  assert.equal(f.screen().reason, undefined);
});

test('a cut ends an order and reconnecting the same view cannot clear uncertainty or retry', t => {
  const f = setup(t);
  f.source.read(ready());
  f.screen().choose({ level: high.token });
  f.state.view = '';
  f.refresh();
  assert.equal(f.changing(), false);
  assert.equal(f.screen().recover, true);
  f.state.view = 'view';
  f.refresh();
  f.source.bootstrap(ready(next));
  assert.equal(f.screen().selection, undefined);
  assert.equal(f.screen().recover, true);
  assert.equal(f.posts.length, 1);
  f.screen().choose({ inspect: true });
  const { orderId } = f.posts[1];
  f.source.result({ orderId, disposition: 'refused', reason: 'busy' });
  assert.equal(f.screen().recover, true);
  assert.equal(f.screen().inspect, true);
  assert.equal(f.screen().locked, false);
});

test('a stale rejection cannot discard a newer measurement and a new block replaces an old reason', async t => {
  const f = setup(t, async () => Response.json({ reason: 'stale' }, { status: 409 }));
  f.source.read(ready());
  f.screen().choose({ level: high.token });
  f.source.read(ready(next, fable, null));
  await flush();
  assert.equal(f.screen().selection?.current.model.name, fable.name);
  f.source.read({ ...empty, availability: 'unavailable', reason: 'route' });
  assert.equal(f.screen().status, 'unavailable');
  assert.equal(f.screen().reason, 'route');
});

test('a control update cannot prolong the lifetime of observations', t => {
  const f = setup(t);
  f.source.read(ready(), false);
  t.mock.timers.tick(28_000);
  f.source.read(ready());
  t.mock.timers.tick(2000);
  assert.equal(f.screen().selection, undefined);
  assert.equal(f.screen().inspect, false);
  assert.equal(f.screen().locked, true);
  assert.equal(f.screen().status, 'stale');
  assert.deepEqual(f.screen().retained?.current, ready().current);
  f.screen().choose({ inspect: true });
  f.screen().choose({ level: high.token });
  assert.equal(f.control(), 0);
});

test('should keep a pending change visible through null and unavailable readings', t => {
  const f = setup(t);
  f.source.read(ready());
  f.screen().choose({ level: high.token });
  f.source.bootstrap(null);
  assert.equal(f.screen().status, 'pending');
  assert.equal(f.screen().locked, true);
  assert.deepEqual(f.screen().retained?.current, ready().current);
  f.source.read({ ...empty, availability: 'unavailable', reason: 'version' });
  assert.equal(f.screen().status, 'pending');
  f.source.result({ orderId: f.posts[0].orderId, disposition: 'uncertain', reason: 'lost-link' });
  assert.equal(f.screen().recover, true);
  f.source.bootstrap(null);
  assert.equal(f.screen().recover, true);
  assert.equal(f.screen().locked, true);
});
