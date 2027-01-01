// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { createAgentSession, type AgentOptions } from '../../src/agent.js';

type Body = Parameters<AgentOptions['transport']>[1];
const reply = (content: unknown[], stop_reason: string) =>
  Response.json({ type: 'message', role: 'assistant', stop_reason, content });
const done = () => reply([{ type: 'text', text: 'done' }], 'end_turn');

/** A model that asks for `reads` files one after the other, then answers. */
function fixture(reads: number, limits?: AgentOptions['limits']) {
  const bodies: Body[] = [];
  const execute = vi.fn(async () => ({ status: 'ok' }));
  const agent = createAgentSession({
    model: { modelId: 'm', providerId: 'gateway' },
    scope: { workspaceId: 'w', userId: 'u', sessionId: 's', canWrite: false, readOnly: true, currentUserRole: null },
    tools: [{ name: 'read', inputSchema: {}, projectedResultBytes: 10, validate: () => true, execute }],
    authorize: async () => true, effect: async () => {},
    transport: async (_, body) => {
      bodies.push(body);
      return bodies.length > reads ? done()
        : reply([{ type: 'tool_use', id: `call-${bodies.length}`, name: 'read', input: {} }], 'tool_use');
    },
    limits: { contextWindow: 200_000, ...limits },
  });
  return { agent, bodies, execute };
}

it('finishes a task of 30 rounds when the host allows 40', async () => {
  const { agent, execute } = fixture(30, { maxRounds: 40 });
  expect(await agent.turn('go')).toBe('done');
  expect(execute).toHaveBeenCalledTimes(30);
});

it('stops at the limit of the host without running the last call', async () => {
  const { agent, execute } = fixture(30, { maxRounds: 3 });
  await expect(agent.turn('go')).rejects.toThrow('Tool iteration limit');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('keeps ten rounds without the setting', async () => {
  const { agent, execute } = fixture(30);
  await expect(agent.turn('go')).rejects.toThrow('Tool iteration limit');
  expect(execute).toHaveBeenCalledTimes(9);
});

it('asks for an answer of the size set by the host, 1,024 tokens without the setting', async () => {
  const set = fixture(1, { maxTokens: 16_000 }), unset = fixture(1);
  await set.agent.turn('go');
  await unset.agent.turn('go');
  expect(set.bodies.map(b => b.max_tokens)).toEqual([16_000, 16_000]);
  expect(unset.bodies.map(b => b.max_tokens)).toEqual([1024, 1024]);
});

it('reserves the size of the answer in the context', async () => {
  const budget = vi.fn();
  const agent = createAgentSession({
    model: { modelId: 'm', providerId: 'gateway' },
    scope: { workspaceId: 'w', userId: 'u', sessionId: 's', canWrite: false, readOnly: true, currentUserRole: null },
    transport: async () => done(), budget, countTokens: async () => Response.json({ input_tokens: 500 }),
    limits: { contextWindow: 100_000, maxTokens: 16_000 },
  });
  await agent.turn('go');
  expect(budget).toHaveBeenCalledWith(expect.objectContaining({ estimatedTokens: 16_500, source: 'count_tokens' }));
});

it.each([{ maxTokens: 0 }, { maxTokens: 1.5 }, { maxRounds: 0 }, { maxRounds: NaN }])('rejects %o', limits => {
  expect(() => fixture(1, limits)).toThrow('Invalid budget');
});
