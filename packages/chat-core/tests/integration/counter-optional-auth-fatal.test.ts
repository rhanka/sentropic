import { expect, it, vi } from 'vitest';
import { createAgentSession, type AgentOptions } from '../../src/agent.js';
import { estimateHostedBudget, resolveBudgetZone } from '../../src/context-budget.js';

const options = {
  model: { modelId: 'm', providerId: 'gateway' },
  scope: { workspaceId: 'w', userId: 'u', sessionId: 's', canWrite: false, readOnly: true, currentUserRole: null },
};
const reply = () => Response.json({ type: 'message', role: 'assistant', stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'ok' }] });

it.each([401, 403, 500])('counter-optional-auth-fatal (%s)', async status => {
  const transport = vi.fn(async () => reply());
  const agent = createAgentSession({ ...options, transport, countTokens: async () => new Response(null, { status }) });
  await expect(agent.turn('hello')).rejects.toThrow(String(status));
  expect(transport).not.toHaveBeenCalled();
  expect(agent.events()).toEqual([]);
});

it.each([400, 404, 'invalid', 'timeout', 'missing'])('labels the UTF-8 fallback for %s', async kind => {
  const budget = vi.fn();
  const countTokens: AgentOptions['countTokens'] = kind === 'missing' ? undefined : async () =>
    kind === 'timeout' ? new Promise(() => {}) : kind === 'invalid' ? Response.json({ input_tokens: -1 })
      : new Response(null, { status: Number(kind) });
  const agent = createAgentSession({ ...options, transport: async () => reply(), countTokens, budget,
    limits: { countTimeoutMs: 10 } });
  expect(await agent.turn('🗺'.repeat(100))).toBe('ok');
  expect(budget).toHaveBeenCalledWith(expect.objectContaining({ source: 'utf8-estimate', maxTokens: 8192 }));
  expect(budget.mock.calls[0][0].estimatedTokens).toBeGreaterThan(400 + 1024);
});

it('counts the complete input and reserves output before admitting a model call', async () => {
  const budget = vi.fn(), transport = vi.fn(async () => reply());
  const countTokens = vi.fn(async () => Response.json({ input_tokens: 8000 }));
  const agent = createAgentSession({ ...options, transport, budget, countTokens,
    limits: { contextWindow: 10000 }, recall: 'memory', skills: ['skill'],
    tools: [{ name: 'lookup', inputSchema: { type: 'object' }, validate: () => true }], effect: async () => {} });
  await expect(agent.turn('ask')).rejects.toThrow(/budget/i);
  expect(countTokens).toHaveBeenCalledWith('/v1/messages/count_tokens', {
    model: 'm', system: 'memory\n\nskill', messages: [{ role: 'user', content: 'ask' }],
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
  }, expect.any(AbortSignal));
  expect(budget).toHaveBeenCalledWith(expect.objectContaining({ estimatedTokens: 9024, zone: 'hard', source: 'count_tokens' }));
  expect(transport).not.toHaveBeenCalled();
});

it('defers a projected result before invoking any executor', async () => {
  const execute = vi.fn();
  const transport = vi.fn().mockResolvedValueOnce(Response.json({ type: 'message', role: 'assistant',
    stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'lookup', id: 'a', input: {} }] }))
    .mockResolvedValueOnce(reply());
  const agent = createAgentSession({ ...options, transport, authorize: async () => true, effect: async () => {},
    tools: [{ name: 'lookup', inputSchema: {}, validate: () => true, execute, projectedResultBytes: 8000 }] });
  await agent.turn('ask');
  expect(execute).not.toHaveBeenCalled();
  expect(agent.events().find(e => e.eventType === 'tool_call_result')?.data)
    .toMatchObject({ result: { status: 'deferred' } });
});

it('retains hosted thresholds and supports local policy', () => {
  expect([84, 85, 91, 92].map(p => resolveBudgetZone(p))).toEqual(['normal', 'soft', 'soft', 'hard']);
  expect([74, 75, 89, 90].map(p => resolveBudgetZone(p, 75, 90))).toEqual(['normal', 'soft', 'soft', 'hard']);
});

it('matches the original server trace including role, raw input, schemas and rounded boundaries', () => {
  const serialize = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v);
  const tools = [{ name: 'read' }], rawInput = ['abc', { output: 'xyz' }];
  for (const size of [0, 3300, 3350, 3600, 3650, 6000]) {
    const messages = [{ role: 'user', content: 'x'.repeat(size) }];
    const chars = 'user:'.length + size + serialize(tools).length + rawInput.map(serialize).join('').length;
    const estimatedTokens = Math.max(1, Math.ceil(chars / 4));
    const occupancyPct = Math.min(100, Math.round(estimatedTokens / 1000 * 100));
    expect(estimateHostedBudget({ messages, tools, rawInput }, 1000, serialize)).toEqual({
      estimatedTokens, maxTokens: 1000, occupancyPct,
      zone: occupancyPct >= 92 ? 'hard' : occupancyPct >= 85 ? 'soft' : 'normal',
    });
  }
});
