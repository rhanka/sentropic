import { expect, it, vi } from 'vitest';
import { createAgentSession, type AgentOptions, type Message } from '../../src/agent.js';

const older: Message[] = [
  { role: 'user', content: 'old goal' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'wire', name: 'search', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'wire', is_error: false,
    content: 'evidence' + 'x'.repeat(12000) }] },
  { role: 'assistant', content: 'established' },
];
const recent: Message[] = [{ role: 'user', content: 'recent' }, { role: 'assistant', content: 'answer' }];
const history = [...older, ...recent];
const reply = (text: string) => Response.json({ type: 'message', role: 'assistant', stop_reason: 'end_turn',
  content: [{ type: 'text', text }] });

function fixture(extra: Partial<AgentOptions> = {}) {
  const calls: Parameters<AgentOptions['transport']>[1][] = [];
  const save = vi.fn(async () => ({ version: 1, success: true }));
  const agent = createAgentSession({
    model: { modelId: 'm', providerId: 'gateway' }, history, checkpoints: { save },
    scope: { workspaceId: 'w', userId: 'u', sessionId: 's', canWrite: false, readOnly: true, currentUserRole: null },
    tools: [{ name: 'search', inputSchema: {}, validate: () => true }], effect: async () => {},
    transport: async (_, body) => { calls.push(body); return reply(body.max_tokens === 700 ? 'key points' : 'done'); },
    ...extra,
  });
  return { agent, calls, save };
}

it('compact-whole-groups', async () => {
  const { agent, calls, save } = fixture();
  await agent.turn('/compact pending work');
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ model: 'm', stream: false, max_tokens: 700 });
  expect(calls[0]).not.toHaveProperty('tools');
  const prompt = calls[0].messages[0].content;
  for (const text of ['pending work', 'old goal', 'tool_use', 'wire', 'tool_result', 'evidence', 'established'])
    expect(prompt).toContain(text);
  expect(prompt).not.toContain('recent');
  expect(prompt).not.toContain('x'.repeat(3000));
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]).toMatchObject([expect.any(String), {
    coveredSequence: 4, digest: expect.stringMatching(/^[a-f0-9]{64}$/), messages: recent, summary: 'key points',
  }]);
  await agent.turn('next');
  expect(calls[1].messages).toEqual([...recent, { role: 'user', content: 'next' }]);
  expect(calls[1].system).toContain('key points');
  expect(history[2]).toEqual(older[2]);
});

it('automatically compacts at 75 percent, recounts the complete candidate then commits', async () => {
  const trace: string[] = [];
  const { agent, calls } = fixture({
    countTokens: async (_, body) => {
      trace.push(body.system?.includes('key points') ? 'after' : body.messages.length === 1 ? 'summary' : 'before');
      return Response.json({ input_tokens: body.messages.length > 5 ? 5120 : 400 });
    },
    checkpoints: { save: async () => { trace.push('save'); return { success: true, version: 1 }; } },
  });
  expect(await agent.turn('next')).toBe('done');
  expect(trace).toEqual(['before', 'summary', 'after', 'save']);
  expect(calls[1].messages).toHaveLength(3);
});

it.each(['save', 'recount', 'summary'])('retains originals after failed %s', async phase => {
  let fail = true;
  const { agent, calls } = fixture({
    countTokens: async (_, body) => Response.json({ input_tokens:
      fail && phase === 'recount' && body.system ? 8000 : 200 }),
    checkpoints: { save: async () => ({ version: 1, success: phase !== 'save' }) },
    ...(phase === 'summary' && { transport: async (_, body) => {
      calls.push(body);
      return fail ? new Response(null, { status: 503 }) : reply('done');
    } } as Partial<AgentOptions>),
  });
  await expect(agent.compact()).rejects.toThrow(phase === 'summary' ? /503/ : phase === 'recount' ? /budget/i : /checkpoint/i);
  expect(calls[0].max_tokens).toBe(700);
  fail = false;
  expect(await agent.turn('next')).toBe('done');
  expect(calls.at(-1)?.messages).toEqual([...history, { role: 'user', content: 'next' }]);
  expect(calls.at(-1)?.system).toBeUndefined();
});

it('rejects a torn group before spending on a summary', async () => {
  const { agent, calls, save } = fixture({ history: [...older.slice(0, 2), ...recent] });
  await expect(agent.compact()).rejects.toThrow(/incomplete/i);
  expect(calls).toEqual([]);
  expect(save).not.toHaveBeenCalled();
});

it('recounts a hard projection, then defers if the projected tool still cannot fit', async () => {
  const execute = vi.fn(), transport = vi.fn()
    .mockResolvedValueOnce(Response.json({ type: 'message', role: 'assistant', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'second', name: 'search', input: {} }] }))
    .mockResolvedValueOnce(reply('reduced')).mockResolvedValueOnce(reply('narrowed'));
  const { agent, save } = fixture({ transport, countTokens: async () => Response.json({ input_tokens: 300 }),
    tools: [{ name: 'search', inputSchema: {}, validate: () => true, execute, projectedResultBytes: 8000 }],
    authorize: async () => true });
  expect(await agent.turn('check')).toBe('narrowed');
  expect(save).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
  expect(transport.mock.calls[2][1].system).toContain('reduced');
  expect(agent.events().find(e => e.eventType === 'tool_call_result')?.data)
    .toMatchObject({ result: { status: 'deferred' } });
});

it('keeps only one writer while summary persistence is pending', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const { agent } = fixture({ checkpoints: { async save() {
    await pending;
    return { version: 1, success: true };
  } } });
  const { compact } = agent;
  const first = compact('goals');
  await expect(agent.turn('busy')).rejects.toThrow(/busy/i);
  release();
  expect(await first).toBe('key points');
  expect(await compact()).toMatch(/no older/i);
});

it('trims old results in the retained view without changing the transcript or latest group', async () => {
  const history = [...recent, ...older.slice(0, 3),
    { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'last', name: 'search', input: {} }] },
    { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'last',
      content: 'z'.repeat(2500), is_error: false }] }, older[3]];
  const original = structuredClone(history);
  const { agent, calls, save } = fixture({ history });
  await agent.turn('next');
  const view = calls.at(-1)!.messages;
  expect(view[2]).toMatchObject({ content: [{ tool_use_id: 'wire', content: expect.stringMatching(/^evidence.*…$/) }] });
  expect(view[4]).toEqual(history[6]);
  expect(save.mock.calls[0]).toMatchObject([expect.any(String), { coveredSequence: 2, messages: view.slice(0, -1) }]);
  expect(history).toEqual(original);
  await agent.turn('again');
  expect(calls.at(-1)!.messages.slice(0, 5)).toEqual(view.slice(0, 5));
});

it.each([true, false])('isolates in-turn summaries and preserves full groups (journal succeeds=%s)', async success => {
  const journal = vi.fn();
  if (!success) journal.mockRejectedValueOnce(new Error('disk'));
  const use = (id: string) => Response.json({ type: 'message', role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', name: 'search', id, input: { id } }] });
  const transport = vi.fn().mockResolvedValueOnce(use('first')).mockResolvedValueOnce(use('second'))
    .mockResolvedValueOnce(reply('first evidence')).mockResolvedValueOnce(reply('done'))
    .mockResolvedValueOnce(reply('next'));
  const { agent, save } = fixture({ history: [], transport, journal, authorize: async () => true,
    tools: [{ name: 'search', validate: () => true, inputSchema: {}, projectedResultBytes: 100,
      execute: async () => ({ data: 'q'.repeat(3150) }) }] });
  if (success) await expect(agent.turn('goal')).resolves.toBe('done');
  else await expect(agent.turn('goal')).rejects.toThrow('disk');
  expect(save).not.toHaveBeenCalled();
  const summary = transport.mock.calls[2][1], final = transport.mock.calls[3][1];
  expect(summary.max_tokens).toBe(700);
  expect(summary.tools).toBeUndefined();
  expect(summary.messages[0].content).toContain('first');
  expect(summary.messages[0].content).not.toContain('second');
  expect(final.system).toContain('first evidence');
  expect(final.messages).toMatchObject([{ content: 'goal' }, { content: [{ id: 'second' }] },
    { content: [{ tool_use_id: 'second', content: expect.stringContaining('q'.repeat(3150)) }] }]);
  expect(journal.mock.calls[0][0].messages).toHaveLength(6);
  expect(journal.mock.calls[0][0].messages[2].content[0].content).toContain('q'.repeat(3150));
  await agent.turn('retry');
  const retry = transport.mock.calls[4][1];
  expect(retry.system).toBeUndefined();
  if (success) {
    expect(retry.messages[2].content[0].content).toMatch(/…$/);
    expect(save.mock.calls[0]).toMatchObject([expect.any(String), { coveredSequence: 0, messages: retry.messages.slice(0, -1) }]);
  } else expect(retry.messages).toEqual([{ role: 'user', content: 'retry' }]);
});
