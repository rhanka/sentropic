import { expect, it, vi } from 'vitest';
import { runSessionTurn, type SessionTurnUsage } from '../src/index.js';

it('stops after a tool result when its dispatch uses the budget and replays the terminal meter', async () => {
  const usage = { contextTokens: 12, inputTokens: 12, outputTokens: 3, estimatedSpendMicros: 5 };
  const generate = vi.fn().mockImplementationOnce((_request, _signal, record: (usage: SessionTurnUsage) => void) => {
    record(usage);
    return { call: { id: 'tool', command: 'pwd', timeoutMs: 100 } };
  }).mockResolvedValue({ answer: 'unexpected extra dispatch' });
  const execute = vi.fn().mockResolvedValue({ stdout: '/repo', stderr: '', exitCode: 0, truncated: false });
  const stored: string[] = [];
  await runSessionTurn('task', { model: { generate }, shell: { execute }, memory: { read: async () => 'view' },
    events: { emit: event => { stored.push(JSON.stringify(event)); } } }, new AbortController().signal,
  { budgetMicros: 5, deadlineAt: 1000, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100 });

  expect(generate).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(1);
  const replay = stored.map(event => JSON.parse(event));
  expect(replay).toMatchObject([{ type: 'shell' }, { type: 'terminal', reason: 'exhausted',
    meter: { ...usage, remainingBudgetMicros: 0, elapsedMs: expect.any(Number) } }]);
});
