import { expect, it, vi } from 'vitest';
import { runSessionTurn } from '../src/index.js';
import { executeSessionTurnShell } from '../src/session-turn-shell.js';

const call = { id: 'call-1', command: 'cat src/answer.ts', timeoutMs: 900 };
const limits = { deadlineAt: 1600, shellTimeoutMs: 700, maxOutputBytes: 5, budgetMicros: 1 };
const shellOutput = { stdout: 'éé', stderr: 'abc', exitCode: 13, truncated: false };

it('continues with the refreshed view and bounded output under the original call ID', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const signal = new AbortController().signal;
    const generate = vi.fn().mockResolvedValueOnce({ call }).mockResolvedValueOnce({ answer: 'done' });
    const execute = vi.fn().mockResolvedValue(shellOutput);
    const read = vi.fn().mockResolvedValueOnce('before').mockResolvedValueOnce('after');
    const emit = vi.fn();
    const answer = await runSessionTurn('task', { model: { generate }, shell: { execute }, memory: { read }, events: { emit } }, signal, limits);

    expect(generate).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledExactlyOnceWith(call.command, 600, signal);
    const result = { call, stdout: 'éé', stderr: 'a', exitCode: 13, truncated: true };
    expect(generate).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'after', toolResult: result }), signal, expect.any(Function));
    expect(emit).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: 'shell', result }));
    expect(answer).toBe('done');
  } finally {
    now.mockRestore();
  }
});

it('forwards a mid-call cancellation and releases no result', async () => {
  const controller = new AbortController();
  const execute = vi.fn(async (_command: string, _timeout: number, signal: AbortSignal) => {
    controller.abort();
    signal.throwIfAborted();
    return shellOutput;
  });
  const options = { ...limits, deadlineAt: Date.now() + 5000 };

  await expect(executeSessionTurnShell(call, { execute }, options, controller.signal)).rejects.toHaveProperty('name', 'AbortError');
  expect(execute).toHaveBeenCalledExactlyOnceWith(call.command, 700, controller.signal);
});
