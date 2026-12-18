import { expect, it, vi } from 'vitest';
import { createAgentSession, type AgentOptions } from '../../src/agent.js';

const text = (text: string) => ({ type: 'text', text });
const call = (id: string) => ({ type: 'tool_use', name: 'lookup', id, input: { id } });
const reply = (content: unknown[], stop_reason = 'tool_use') =>
  Response.json({ type: 'message', role: 'assistant', stop_reason, content });
const options = {
  model: { modelId: 'm', providerId: 'gateway' },
  scope: { workspaceId: 'w', userId: 'u', sessionId: 's', canWrite: false, readOnly: true, currentUserRole: null },
  tools: [{ name: 'lookup', inputSchema: {}, validate: () => true, execute: vi.fn(async () => ({ ok: true })) }],
  authorize: async (_: string, args: object) => (args as { id: string }).id !== 'b',
  effect: async () => {},
};

it('two-groups-same-ids', async () => {
  const first = [text('checking'), call('a'), call('b')], second = [call('c')];
  const responses = [reply(first), reply(second), reply([text('done')], 'end_turn'), reply([text('next')], 'end_turn')];
  const requests: Parameters<AgentOptions['transport']>[1][] = [];
  const journal = vi.fn(async () => {});
  const agent = createAgentSession({ ...options, journal, transport: async (_, body) => {
    requests.push(body);
    return responses.shift()!;
  } });
  expect(await agent.turn('ask')).toBe('done');
  const output = (tool_use_id: string, is_error = false) => ({ type: 'tool_result', tool_use_id, is_error,
    content: JSON.stringify(is_error ? { status: 'denied' } : { ok: true }) });
  const expected = [{ role: 'user', content: 'ask' }, { role: 'assistant', content: first },
    { role: 'user', content: [output('a'), output('b', true)] }, { role: 'assistant', content: second },
    { role: 'user', content: [output('c')] }];
  expect(requests[1].messages).toEqual(expected.slice(0, 3));
  expect(requests[2].messages).toEqual(expected);
  const committed = [...expected, { role: 'assistant', content: 'done' }];
  expect(journal).toHaveBeenCalledWith(expect.objectContaining({ messages: committed }));
  await agent.turn('follow');
  expect(requests[3].messages).toEqual([...committed, { role: 'user', content: 'follow' }]);
  expect(options.tools[0].execute).toHaveBeenCalledTimes(2);
  expect(agent.events().filter(e => e.eventType === 'done')).toHaveLength(2);
});

it('checks cancellation after journal and rejects invalid cursors', async () => {
  const agent = createAgentSession({ ...options, transport: async () => reply([text('done')], 'end_turn'),
    journal: async () => { expect(agent.events()).toEqual([]); agent.abort(); } });
  await expect(agent.turn('ask')).rejects.toMatchObject({ name: 'AbortError' });
  expect(agent.events()).toEqual([]);
  expect(() => agent.events(-1)).toThrow(RangeError);
  expect(() => agent.events(1.5)).toThrow(RangeError);
});
