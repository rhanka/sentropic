import { expect, it, vi } from 'vitest';
import { createAgentSession, type AgentOptions } from '../../src/agent.js';

const scope = { workspaceId: 'ws', userId: 'u', sessionId: 's',
  readOnly: true, canWrite: false, currentUserRole: 'viewer' };
const model = { providerId: 'anthropic', modelId: 'selected' };
const answer = { type: 'message', role: 'assistant', stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'hello' }] };
const session = (transport: AgentOptions['transport'], options: Partial<AgentOptions> = {}) =>
  createAgentSession({ scope, model, transport, ...options });

it('core-text-one-turn sends one bounded question and commits the sequenced response', async () => {
  const transport = vi.fn(async () => Response.json(answer));
  const journal = vi.fn(async () => {});
  const agent = session(transport, { journal });
  expect(await agent.turn('hi')).toBe('hello');
  expect(transport).toHaveBeenCalledOnce();
  expect(transport).toHaveBeenCalledWith('/v1/messages', {
    model: 'selected', max_tokens: 1024, stream: false, messages: [{ role: 'user', content: 'hi' }],
  }, expect.any(AbortSignal));
  expect(agent.events().map(e => [e.sequence, e.eventType])).toEqual([[1, 'content_delta'], [2, 'done']]);
  expect(agent.events(1)).toHaveLength(1);
  expect(journal).toHaveBeenCalledWith({ scope, model, prompt: 'hi', content: 'hello' });
});

it.each([
  { ...answer, stop_reason: 'max_tokens' }, { ...answer, content: [] },
  { ...answer, content: [...answer.content, { type: 'tool_use' }] }, { type: 'error' },
])('rejects an incomplete or unexpected answer without success', async body => {
  const agent = session(async () => Response.json(body));
  await expect(agent.turn('hi')).rejects.toThrow();
  expect(agent.events().some(e => e.eventType === 'done')).toBe(false);
});

it('aborts an active turn, rejects overlap and discards failed history', async () => {
  const agent = session(async (_, body) => {
    expect(body.messages).toHaveLength(1);
    return Response.json(answer);
  });
  const pending = agent.turn('cancel');
  const overlap = agent.turn('overlap');
  agent.abort();
  await expect(overlap).rejects.toThrow(/busy/);
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(await agent.turn('retry')).toBe('hello');
});

it('withholds success on journal failure', async () => {
  const agent = session(async () => Response.json(answer), {
    journal: async () => { throw new Error('disk'); },
  });
  await expect(agent.turn('hi')).rejects.toThrow('disk');
  expect(agent.events().some(e => e.eventType === 'done')).toBe(false);
});

it('bounds a stalled transport even when it ignores abort', async () => {
  const agent = session(() => new Promise(() => {}), { limits: { timeoutMs: 10 } });
  await expect(agent.turn('hi')).rejects.toMatchObject({ name: 'TimeoutError' });
});

it('keeps only committed messages across turns and sequences events across streams', async () => {
  const transport = vi.fn(async () => Response.json(answer));
  const agent = session(transport);
  await agent.turn('first');
  await agent.turn('second');
  expect(transport).toHaveBeenLastCalledWith('/v1/messages', expect.objectContaining({
    messages: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'second' }],
  }), expect.any(AbortSignal));
  expect(agent.events(2).map(e => e.sequence)).toEqual([3, 4]);
});
