import assert from 'node:assert/strict';
import { test } from 'node:test';
import { project } from '../../src/chat/projection.ts';

function event(kind: string, data: object, sequence = 1) {
  return { sid: 's', producer: 'p', cliSeq: sequence, kind,
    payload: { turnId: 'turn', sequence, data: { ...data } } };
}

test('text, function arguments, terminal output and completion remain in source order', () => {
  const call = { toolCallId: 'call' };
  const events = [
    event('content_delta', { delta: 'First' }),
    event('tool_call_start', { ...call, name: 'run', argumentsText: '{' }, 2),
    event('tool_call_delta', { ...call, delta: '}' }, 3),
    event('tool_call_result', { ...call, output: '🐈', isError: false, truncated: true, originalBytes: 44 }, 4),
    event('content_delta', { delta: 'Last' }, 5),
    event('done', { finishReason: 'stop', usage: 'private' }, 6),
  ].map(source => project(source)!);
  assert.deepEqual(events.map(e => [e.streamId, e.sequence]), [1, 2, 3, 4, 5, 6].map(i => ['turn', i]));
  assert.deepEqual(events.map(e => e.data), [
    { delta: 'First' }, { tool_call_id: 'call', name: 'run', args: '{' },
    { tool_call_id: 'call', delta: '}' },
    { tool_call_id: 'call', result: { status: 'completed', output: '🐈' }, truncated: true, originalBytes: 44 },
    { delta: 'Last' }, { finishReason: 'stop' },
  ]);
});

test('malformed results, hidden events and provider errors cannot become browser output', () => {
  const result = { toolCallId: 'call', output: 'bad', isError: true };
  assert.equal(project(event('tool_call_result', { ...result, output: {} })), undefined);
  assert.equal(project(event('tool_call_result', { ...result, isError: 'false' })), undefined);
  assert.deepEqual(project(event('tool_call_result', result))?.data.result, { status: 'failed', output: 'bad' });
  assert.equal(project(event('reasoning_delta', { delta: 'private' })), undefined);
  assert.equal(project(event('error', { code: 'private' })), undefined);
  assert.deepEqual(project(event('error', { code: 'refused', stack: 'private' }))?.data, { code: 'refused' });
});
