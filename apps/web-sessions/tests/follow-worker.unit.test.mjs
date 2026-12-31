import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

function setup() {
  let value = {};
  let lock = Promise.resolve();
  Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => {
    const result = lock.then(run);
    lock = result.catch(() => {});
    return result;
  } } });
  window.chrome = { storage: { session: {
    get: async () => JSON.parse(JSON.stringify(value)),
    set: async items => { value = items; },
  } } };
  window.makeCase = () => {
    const address = 'https://chatgpt.com/c/one';
    const target = { tabId: 42, address, documentId: 'document' };
    const record = { id: 'conversation', address };
    const cursor = 'question';
    const started = [];
    const calls = [];
    const pages = [];
    const turn = { key: 'answer', role: 'assistant', text: 'First part.' };
    const channel = { locate: async () => target, cancel: () => calls.push('cancel'),
      async command(_target, command) {
        calls.push(command.action);
        if (command.action === 'follow') { started.push(command.watchId); return { ok: true }; }
        if (command.action === 'verify-completion') return { unchanged: true };
        return { cursor, turns: [{ ...turn }] };
      },
    };
    const store = { get: async () => ({ record }), savePage: async (_id, page) => pages.push(page.turns.at(-1)) };
    const completed = [];
    const failures = [];
    const make = () => fixture.createFollowWorker(store, channel, async () => ({}), {
      rules: async () => ['rule'],
      complete: async (follow, key, text) => completed.push([follow.cursor, follow.rules, key, text]),
      failed: async (_follow, reason) => failures.push(reason),
    });
    const signal = new AbortController().signal;
    const update = event => ({ address, sessionId: record.id, watchId: started.at(-1), event, observed: turn.text });
    const content = () => update({ type: 'content_replace', data: { turnKey: turn.key, text: turn.text } });
    const done = observedRunning => update({ type: 'done',
      data: { metadata: { state: 'complete', turnKey: turn.key, observedRunning } } });
    return { make, record, target, cursor, signal, started, calls, pages, completed, failures, turn, content, done };
  };
}

test('a restarted worker keeps one watch, saves partial text and uses the saved cursor and rule', async () => {
  const result = await onPage('', ['worker/follow'], async () => {
    const { make, record, target, cursor, signal, started, pages, completed, turn, content, done } = window.makeCase();
    const first = make();
    await Promise.all([first.background(record.id, cursor, signal), first.background(record.id, cursor, signal)]);
    await first.receive(content(), target);
    const restarted = make();
    const stale = await restarted.receive({ ...content(), watchId: 'previous' }, target);
    turn.text = 'After the worker stopped.';
    await restarted.receive(content(), target);
    turn.text = 'The complete answer.';
    await restarted.receive(done(true), target);
    const repeated = await make().receive(done(true), target);
    await restarted.background(record.id, cursor, signal);
    await restarted.receive(done(false), target);
    return JSON.stringify({ stale, repeated, starts: started.length, pages, completed });
  }, setup);
  const { stale, repeated, starts, pages, completed } = JSON.parse(result);
  assert.deepEqual([stale, repeated, starts], [false, false, 2]);
  assert.deepEqual(pages.map(turn => [turn.text, turn.state]), [
    ['First part.', 'running'], ['After the worker stopped.', 'running'],
    ['The complete answer.', 'complete'], ['The complete answer.', 'complete'],
  ]);
  assert.deepEqual(completed, [['question', ['rule'], 'answer', 'The complete answer.']]);
});

test('tab navigation ends a follow and both stops win over concurrent starts', async () => {
  const result = await onPage('', ['worker/follow'], async () => {
    const { make, record, target, cursor, signal, calls, content, done, completed, failures } = window.makeCase();
    const worker = make();
    const observer = worker.follow(target, record, cursor, signal);
    const firstEvent = observer.next();
    await worker.background(record.id, cursor, signal);
    await worker.tabChanged(target.tabId, target.address + '-moved');
    const event = (await firstEvent).value;
    await observer.next();
    const afterMove = await worker.receive(content(), target);
    const blocked = [];
    for (const id of [record.id, undefined]) {
      await worker.background(record.id, cursor, signal);
      const stop = worker.stop(id, async () => {});
      blocked.push(await worker.background(record.id, cursor, signal).then(() => 'started', error => error.message));
      await stop;
      blocked.push(await make().receive(done(true), target));
    }
    return JSON.stringify({ event, afterMove, blocked, calls, completed, failures });
  }, setup);
  assert.deepEqual(JSON.parse(result), {
    event: { type: 'refused', data: { reason: 'site_changed', detail: 'wrong_session' } },
    afterMove: false, blocked: ['stopped', false, 'stopped', false],
    calls: ['follow', 'cancel', 'follow', 'cancel', 'follow', 'cancel'], completed: [], failures: ['wrong_session'],
  });
});
