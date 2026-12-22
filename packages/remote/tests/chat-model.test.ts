import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserFixture } from './fixtures/ui/browser.ts';
import { projection } from '../src/ui/chat/model.ts';
import { thread } from '../src/ui/chat/thread.ts';

test('interleaved blocks keep their identity, expansion and focus during updates', async t => {
  const f = browserFixture();
  t.after(() => f.window.happyDOM.close());
  const view = thread(f.root, () => assert.fail());
  const model = projection();
  let sequence = 0;
  const apply = (type: string, data: object) => {
    model.apply({ type, data, streamId: 'turn', sequence: ++sequence });
    view.render(model, true);
  };
  apply('content_delta', { delta: 'first' });
  apply('tool_call_start', { tool_call_id: 'tool', args: 'a', name: 'Read' });
  const toggle = f.root.querySelector<HTMLButtonElement>('st-chat-tool-call button')!;
  toggle.click();
  toggle.focus();
  apply('tool_call_delta', { tool_call_id: 'tool', delta: 'b' });
  assert.equal(f.root.querySelector('pre')?.textContent, 'ab');
  apply('tool_call_start', { tool_call_id: 'tool', args: 'snapshot', name: 'Read' });
  apply('content_delta', { delta: 'after' });
  apply('tool_call_result', { tool_call_id: 'tool', result: { status: 'failed', output: '<img src=x>' }, truncated: true });
  assert.equal(f.root.ownerDocument.activeElement, toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(f.root.querySelector('img'), null);
  assert.match(f.root.textContent!, /first.*Read · failed.*snapshot.*<img src=x>.*Truncated.*after/s);
  assert.equal(f.root.querySelectorAll('st-chat-tool-call').length, 1);
});

test('replays deduplicate by position and results stay scoped to each stream', () => {
  const m = projection();
  const result = { type: 'tool_call_result', sequence: 1, streamId: 'a',
    data: { tool_call_id: 'x', result: { status: 'completed', output: 'one' } } };
  assert.ok(m.apply(result));
  assert.equal(m.apply(result), false);
  assert.throws(() => m.apply({ ...result, sequence: 3 }));
  assert.throws(() => m.apply({ ...result, data: {} }));
  m.apply({ ...result, streamId: 'b' });
  m.apply({ ...result, sequence: 2, type: 'tool_call_start', data: { tool_call_id: 'x', name: 'Read' } });
  assert.equal(m.messages.size, 2);
  assert.deepEqual(m.messages.get('assistant:a')?.blocks.map(b => b.type === 'tool-call' && b.status), ['completed']);
});

test('a long stream displays loss and stays bounded', () => {
  const m = projection();
  for (let sequence = 1; sequence <= 530; sequence++) {
    m.apply({ type: 'content_delta', sequence, streamId: 'a', data: { delta: 'x'.repeat(4096) } });
  }
  assert.ok(m.gap);
  assert.ok(JSON.stringify([...m.messages]).length < 1048576);
});

test('the thread evicts old DOM blocks even when a continuing turn keeps the same ID', async t => {
  const f = browserFixture();
  t.after(() => f.window.happyDOM.close());
  const view = thread(f.root, () => assert.fail());
  const model = projection();
  const delta = (sequence: number, text: string) =>
    model.apply({ type: 'content_delta', sequence, streamId: 'same', data: { delta: text } });
  delta(1, 'evicted');
  view.render(model, true);
  const first = f.root.querySelector('st-chat-message')!;
  for (let i = 2; i <= 512; i++) delta(i, 'x');
  delta(513, 'retained');
  view.render(model, true);
  assert.ok(model.gap);
  assert.equal(first.isConnected, false);
  assert.equal(f.root.querySelectorAll('st-chat-message').length, 1);
  assert.equal(f.root.querySelector('st-chat-message p')?.textContent, 'retained');
});
