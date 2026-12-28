import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { claudePicker, type Screen } from '../src/ui/chat/claude-picker/index.ts';
import type { Action } from '../src/ui/chat/claude-picker/contract.ts';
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

test('silence leaves no control, explicit discovery waits two seconds and a valid reading restores it', t => {
  const f = setup(t);
  t.mock.timers.tick(3000);
  assert.equal(f.screen(), undefined);
  f.source.bootstrap(null);
  assert.equal(f.screen().status, 'loading');
  t.mock.timers.tick(2000);
  assert.equal(f.screen().status, 'unavailable');
  f.source.read(ready());
  assert.equal(f.screen().selection?.current.model.name, sonnet.name);
  assert.equal(f.control(), 0);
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
    assert.equal(f.changing(), true);
    assert.equal(f.screen().selection!.current.model.name, sonnet.name);
    assert.deepEqual(f.posts.map(p => p.action), [{ revision, model: fable.id, allowReread }]);
    const proof = ready(next, fable, null);
    f.source.result({ orderId: f.posts[0].orderId, disposition: 'applied', revision: next, current: proof.current });
    assert.equal(f.screen().status, 'pending');
    f.source.read(proof);
    await flush();
    assert.equal(f.screen().status, 'applied');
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
  assert.equal(f.posts.length, 1);
});
