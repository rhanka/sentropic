import { expect, it, vi } from 'vitest';
import { runSessionTurn } from '../src/index.js';

it('offers only bash with the current Engram view and returns a direct answer', async () => {
  const generate = vi.fn().mockResolvedValue({ answer: 'src/answer.ts:4' });
  const execute = vi.fn();
  const emit = vi.fn();
  const signal = new AbortController().signal;

  const answer = await runSessionTurn('Where is the answer?', {
    model: { generate }, memory: { read: async () => 'Current Engram view' },
    shell: { execute }, events: { emit },
  }, signal, { deadlineAt: 1000, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 1 });

  expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    task: 'Where is the answer?', view: 'Current Engram view',
    instructions: expect.stringMatching(/\/repo.*\/scratch.*selectors.*meter.*limits/s),
    tools: [{ name: 'bash', inputSchema: {
      type: 'object', additionalProperties: false, required: ['command', 'timeout_ms'],
      properties: { command: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1 } },
    } }],
  }), signal, expect.any(Function));
  expect(answer).toBe('src/answer.ts:4');
  expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'terminal', reason: 'final', answer }));
  expect(execute).not.toHaveBeenCalled();
});
