import { expect, it, vi } from 'vitest';
import { createAgentSession, type AgentOptions } from '../../src/agent.js';

const call = { type: 'tool_use', id: 'a', name: 'bash', input: { command: 'pwd' } };
function fixture(extra: Partial<AgentOptions> = {}, calls = [call]) {
  const trace: string[] = [];
  const execute = vi.fn(async () => {
    trace.push('execute');
    return { stdout: 'long', stderr: '', truncated: false, exitCode: 0 };
  });
  const transport = vi.fn().mockResolvedValueOnce(Response.json({ type: 'message', role: 'assistant',
    stop_reason: 'tool_use', content: calls, usage: { input_tokens: 8, output_tokens: 5 } }))
    .mockResolvedValueOnce(Response.json({ type: 'message', role: 'assistant', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'end' }] }));
  const agent = createAgentSession({
    scope: { workspaceId: 'w', userId: 'u', sessionId: 's', canWrite: false, readOnly: true, currentUserRole: null },
    model: { modelId: 'm', providerId: 'p' }, transport, shell: { execute },
    tools: [{ name: 'bash', inputSchema: { type: 'object' }, validate: () => true }],
    authorize: async () => true, effect: async e => { trace.push(e.phase); },
    limits: { contextWindow: 131072 }, ...extra,
  });
  return { trace, execute, transport, agent };
}

it('denied-call-never-runs', async () => {
  const { trace, execute, agent } = fixture({ authorize: async () => false });
  expect(await agent.turn('check')).toBe('end');
  expect(trace).toEqual(['outcome']);
  expect(execute).not.toHaveBeenCalled();
  expect(agent.events().filter(e => e.eventType === 'tool_call_result')).toMatchObject([
    { data: { tool_call_id: 'a', result: { status: 'denied' } } },
  ]);
});

it('validates before authorization', async () => {
  const authorize = vi.fn(async () => true);
  const { execute, agent } = fixture({ authorize,
    tools: [{ name: 'bash', inputSchema: {}, validate: () => false }] });
  await agent.turn('check');
  expect(authorize).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it('journals around bounded shell execution and keeps unknown spend explicit', async () => {
  const usage = vi.fn();
  const { trace, execute, agent } = fixture({ usage, limits: { shellTimeoutMs: 100, maxOutputBytes: 2 } });
  await agent.turn('check');
  expect(execute).toHaveBeenCalledWith('pwd', 100, expect.any(AbortSignal));
  expect(trace).toEqual(['intent', 'execute', 'outcome']);
  expect(agent.events().find(e => e.eventType === 'tool_call_result')?.data)
    .toMatchObject({ result: { stdout: 'lo', truncated: true } });
  expect(usage).toHaveBeenCalledWith(expect.objectContaining({
    inputTokens: 8, outputTokens: 5, estimatedSpendMicros: null,
  }));
});

it('latches a failed outcome even when runtime catches it and refuses subsequent calls', async () => {
  const { execute, agent, transport } = fixture({ effect: async e => {
    if (e.phase === 'outcome') throw new Error('disk');
  } }, [call, { ...call, id: 'b' }]);
  await expect(agent.turn('check')).rejects.toThrow();
  await expect(agent.turn('again')).rejects.toThrow(/ambiguous/i);
  expect(execute).toHaveBeenCalledOnce();
  expect(transport).toHaveBeenCalledOnce();
  expect(agent.events()).toEqual([]);
});

it('binds authorization to the wire ID and never retries a committed effect after a lost model reply', async () => {
  const authorize = vi.fn(async () => true);
  const { agent, transport, execute } = fixture({ authorize });
  const batch = () => Response.json({ type: 'message', role: 'assistant', stop_reason: 'tool_use', content: [call] });
  transport.mockReset().mockResolvedValueOnce(batch()).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(batch());
  await expect(agent.turn('check')).rejects.toThrow('offline');
  await expect(agent.turn('again')).rejects.toThrow(/repeated/i);
  expect(execute).toHaveBeenCalledOnce();
  expect(authorize).toHaveBeenCalledWith('bash', call.input, expect.any(AbortSignal), call.id);
});

it.each(['validate', 'authorize', 'denied outcome'])('keeps the session usable after a failed %s', async phase => {
  const fail = () => { throw new Error('refused'); };
  const { agent, execute } = fixture({
    tools: [{ name: 'bash', inputSchema: {}, validate: phase === 'validate' ? fail : () => true }],
    authorize: phase === 'authorize' ? fail : async () => false,
    effect: fail,
  });
  await expect(agent.turn('check')).rejects.toThrow('refused');
  expect(execute).not.toHaveBeenCalled();
  await expect(agent.turn('again')).resolves.toBe('end');
});

it.each([0, -1, 1.5, '2', null])('denies invalid shell timeout %s before approval and intent', async timeoutMs => {
  const authorize = vi.fn(async () => true);
  const input = { ...call.input, timeoutMs };
  const { agent, trace } = fixture({ authorize }, [{ ...call, input }]);
  expect(await agent.turn('check')).toBe('end');
  expect(authorize).not.toHaveBeenCalled();
  expect(trace).toEqual(['outcome']);
  expect(agent.events().find(e => e.eventType === 'tool_call_result')?.data)
    .toMatchObject({ result: { status: 'denied' } });
});

it('blocks further turns if recording intent itself fails', async () => {
  const { agent, execute } = fixture({ effect: async () => { throw new Error('disk'); } });
  await expect(agent.turn('check')).rejects.toThrow('disk');
  await expect(agent.turn('again')).rejects.toThrow(/ambiguous/i);
  expect(execute).not.toHaveBeenCalled();
});

it('defaults to 64 KiB of combined shell output with a verified large window', async () => {
  const { agent, execute } = fixture({ limits: { contextWindow: 131072 } });
  const stdout = 'a'.repeat(65532);
  execute.mockResolvedValueOnce({ stdout, stderr: 'ééé', truncated: false, exitCode: 0 });
  expect(await agent.turn('check')).toBe('end');
  const event = agent.events().find(e => e.eventType === 'tool_call_result');
  expect(event?.data).toMatchObject({ result: { stderr: 'éé', truncated: true } });
  expect(event?.data).toMatchObject({ result: { stdout } });
});

it('defers the default shell projection in the unknown model window', async () => {
  const { agent, execute, trace } = fixture({ limits: {} });
  await agent.turn('check');
  expect(execute).not.toHaveBeenCalled();
  expect(trace).toEqual([]);
  expect(agent.events().find(e => e.eventType === 'tool_call_result')?.data)
    .toMatchObject({ result: { status: 'deferred' } });
});
