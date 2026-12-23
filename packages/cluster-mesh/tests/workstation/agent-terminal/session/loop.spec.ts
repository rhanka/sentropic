import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentSession } from '../../../../../chat-core/src/agent.js';
import { createLoop, type LoopOptions } from '../../../../src/workstation/agent-terminal/session/loop.js';
import { createSessionStore } from '../../../../src/workstation/agent-terminal/session/store.js';
import type { Hand, HandResult, ModelRow, Preview, Session, SessionStore, Verdict } from '../../../../src/workstation/agent-terminal/types.js';

type Sent = { model: string; max_tokens: number; system?: string; tools?: unknown[]; messages: { role: string; content: any }[] };
type Answer = { content: unknown[]; stop_reason: string } | { status: number; error: object } | ((signal: AbortSignal) => Promise<Response>);
const text = (value: string): Answer => ({ content: [{ type: 'text', text: value }], stop_reason: 'end_turn' });
const use = (id: string, name = 'read', input: unknown = { path: 'a.ts' }) => ({ type: 'tool_use', id, name, input });
const ask = (...content: unknown[]): Answer => ({ content, stop_reason: 'tool_use' });
const done = (value: string): HandResult => ({ status: 'ok', text: value, truncated: false });
const row = (id: string, extra: Partial<ModelRow> = {}): ModelRow =>
  ({ id, provider: 'fake', state: 'ready', contextWindow: 1_000_000, maxOutput: null, ...extra });
const untilStop = (signal: AbortSignal) => new Promise<Response>((_, reject) =>
  signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

let root: string, store: SessionStore, session: Session, sent: Sent[], answers: Answer[], lines: [string, string][];
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'stp-loop-'));
  store = createSessionStore({ folder: root, env: { HOME: root } });
  session = await store.open();
  [sent, answers, lines] = [[], [], []];
});
afterEach(async () => { await session.close(); rmSync(root, { recursive: true, force: true }); });

const hand = (name: string, asks: Preview['asks'], run: Hand['run']): Hand & { run: ReturnType<typeof vi.fn> } => ({
  name, description: name, schema: { type: 'object' }, resultBytes: 1000, run: vi.fn(run),
  preview: async args => ({ hand: name, verb: name, target: String((args as { path?: string }).path), asks,
    space: 'closed', network: false, gitWrite: false, ...(!('path' in args) && { refusal: 'A path is needed.' }) }),
});
const read = () => hand('read', 'nothing', async () => done('code'));
const yes: Verdict = { allow: true, space: 'closed', network: false, gitWrite: false };

function start(extra: Partial<LoopOptions> = {}) {
  const ask = vi.fn(async (_: Preview, __: AbortSignal) => yes);
  const loop = createLoop({
    createAgent: createAgentSession, session, model: row('m1'), hands: [read()], approver: { ask },
    screen: { line: (kind, value) => { lines.push([kind, value]); }, status: () => {} },
    access: { ensure: async () => ({ endpoint: 'http://127.0.0.1:1', token: 'gate' }), models: async () => [], stop: async () => {} },
    fetch: async (url, init) => {
      expect([url, (init!.headers as Record<string, string>)['x-api-key']]).toEqual(['http://127.0.0.1:1/v1/messages', 'gate']);
      sent.push(JSON.parse(String(init!.body)) as Sent);
      const answer = answers.shift() ?? text('nothing left');
      if (typeof answer === 'function') return answer(init!.signal!);
      if ('status' in answer) return Response.json({ error: answer.error }, { status: answer.status });
      return Response.json({ type: 'message', role: 'assistant', ...answer });
    },
    ...extra,
  });
  return { loop, ask };
}
const roles = () => session.history().map(message => message.role).join(' ');

describe('stp loop: ordinary turns', () => {
  it('reads two files in two rounds, then answers', async () => {
    answers = [ask({ type: 'text', text: 'I look.' }, use('a')), ask(use('b', 'read', { path: 'b.ts' })), text('It is fine.')];
    const { loop } = start({ instructions: 'Use make.' });
    expect(await loop.turn('check')).toEqual({ status: 'done', text: 'It is fine.' });
    expect(sent.map(body => [body.model, body.max_tokens, body.tools?.length])).toEqual(Array(3).fill(['m1', 16_000, 1]));
    expect(sent[0].system).toContain('Use make.');
    expect(sent[2].messages.slice(-2)).toEqual([{ role: 'assistant', content: [use('b', 'read', { path: 'b.ts' })] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', is_error: false, content: 'code' }] }]);
    expect(lines.filter(([kind]) => kind !== 'progress')).toEqual([['assistant', 'I look.'], ['tool', 'read     a.ts'],
      ['tool', 'read     b.ts'], ['assistant', 'It is fine.']]);
    expect(await loop.turn('and now?')).toMatchObject({ status: 'done' });
    expect(sent[3].messages).toHaveLength(7);
  });

  it('works 39 rounds with tools, stops at 40 with a cause, then continues', async () => {
    answers = Array.from({ length: 40 }, (_, n) => ask(use(`c${n}`)));
    const reader = read(), { loop } = start({ hands: [reader] });
    expect(await loop.turn('long')).toMatchObject({ status: 'failed', cause: expect.stringContaining('40 model calls') });
    expect(reader.run).toHaveBeenCalledTimes(39);
    expect(await loop.turn('continue')).toMatchObject({ status: 'done' });
    expect(sent.at(-1)!.messages).toHaveLength(83);
  });

  it('asks before an effect, gives the refusal to the model and writes no intent for it', async () => {
    answers = [ask(use('a', 'edit'), use('b', 'edit')), text('ok')];
    const edit = hand('edit', 'edit', async () => done('saved')), append = vi.spyOn(session, 'append');
    const { loop, ask: question } = start({ hands: [edit] });
    question.mockResolvedValueOnce({ ...yes, allow: false });
    await loop.turn('change it');
    expect(edit.run).toHaveBeenCalledOnce();
    expect(sent[1].messages.at(-1)!.content).toMatchObject([{ tool_use_id: 'a', is_error: true, content: expect.stringContaining('refused') },
      { tool_use_id: 'b', is_error: false, content: 'saved' }]);
    expect(append.mock.calls.map(([record]) => record.type)).toEqual(['prompt', 'reply', 'outcome', 'intent', 'outcome', 'reply', 'end']);
    expect(question.mock.calls[0][0].turn).toBe(question.mock.calls[1][0].turn);
  });

  it('masks secrets for the model and the memory, and bounds a result', async () => {
    const secret = 'ghp_' + 'a1B2'.repeat(8), kept: string[] = [];
    answers = [ask(use('a')), text(`it is ${secret}`)];
    const { loop } = start({ hands: [hand('read', 'nothing', async () => done(`${secret} ${'é'.repeat(900)}`))],
      memory: { start: async () => 'you like tea', said: async (_, who, value) => { kept.push(`${who}: ${value}`); return null; } } });
    expect((await loop.turn(`look at ${secret}`)).text).toBe('it is [masked]');
    expect(JSON.stringify([sent, lines])).not.toContain(secret);
    expect(Buffer.byteLength(sent[1].messages.at(-1)!.content[0].content)).toBeLessThanOrEqual(1000);
    expect(sent[0].system).toContain('you like tea');
    expect(kept).toEqual(['owner: look at [masked]', 'final: it is [masked]']);
  });
});

describe('stp loop: limits of chat-core', () => {
  /** chat-core alone, as published in 0.3.5: what the loop host has to answer. */
  function bare(run: () => Promise<unknown>) {
    const agent = createAgentSession({
      scope: { workspaceId: 'w', sessionId: 's', userId: 'u', readOnly: false, canWrite: true, currentUserRole: null },
      model: { providerId: 'p', modelId: 'm' }, authorize: async () => true, effect: async () => {},
      tools: [{ name: 'read', inputSchema: {}, validate: () => true, execute: run }],
      transport: async (_, body) => {
        sent.push(structuredClone(body) as Sent);
        return Response.json({ type: 'message', role: 'assistant', ...answers.shift() as object });
      },
    });
    return agent;
  }

  it('chat-core alone ends the session on a throwing tool; the loop continues', async () => {
    const boom = async () => { throw new Error('no such file'); };
    answers = [ask(use('a'))];
    const agent = bare(boom);
    await expect(agent.turn('x')).rejects.toThrow('no such file');
    await expect(agent.turn('again')).rejects.toThrow('Ambiguous tool effect');
    answers = [ask(use('a')), text('It is absent.')];
    const { loop } = start({ hands: [hand('read', 'nothing', boom)] });
    expect(await loop.turn('x')).toEqual({ status: 'done', text: 'It is absent.' });
    expect(sent.at(-1)!.messages.at(-1)!.content[0]).toMatchObject({ is_error: true, content: 'read failed: no such file' });
  });

  it('chat-core alone forgets a failed turn; the loop keeps its edits', async () => {
    answers = [ask(use('a')), { content: [], stop_reason: 'max_tokens' } as Answer, text('ok')];
    const agent = bare(async () => done('saved'));
    await expect(agent.turn('first')).rejects.toThrow();
    await agent.turn('second');
    expect(JSON.stringify(sent.at(-1))).not.toContain('saved');
    answers = [ask(use('a')), { content: [], stop_reason: 'max_tokens' } as Answer, text('ok')];
    const { loop } = start({ hands: [hand('read', 'edit', async () => done('saved'))] });
    expect(await loop.turn('first')).toMatchObject({ status: 'failed', cause: expect.stringContaining('cut at 16000 tokens') });
    expect(await loop.turn('second')).toMatchObject({ status: 'done' });
    expect(JSON.stringify(sent.at(-1))).toContain('saved');
    expect(roles()).toBe('user assistant user assistant user assistant');
  });

  it('chat-core alone refuses a repeated call name and drops signatures; the loop gives both back', async () => {
    const signed = (signature: string) => ({ type: 'thinking', thinking: '', signature });
    const same = () => [ask(signed('s1'), use('read')), ask(signed('s2'), use('read'), use('read')), text('ok')];
    answers = same();
    const agent = bare(async () => done('code'));
    await expect(agent.turn('x')).rejects.toThrow();
    expect(JSON.stringify(sent.at(-1))).not.toContain('s1');
    answers = same();
    const { loop } = start();
    expect(await loop.turn('x')).toMatchObject({ status: 'done' });
    expect(sent.at(-1)!.messages.slice(1)).toMatchObject([{ content: [signed('s1'), use('read')] }, { content: [{ tool_use_id: 'read' }] },
      { content: [signed('s2'), use('read-2'), use('read-3')] }, { content: [{ tool_use_id: 'read-2' }, { tool_use_id: 'read-3' }] }]);
    await loop.turn('same model');
    expect(JSON.stringify(sent.at(-1))).toContain('s2');
    loop.useModel(row('m2'));
    await loop.turn('other model');
    expect(sent.at(-1)).toMatchObject({ model: 'm2' });
    expect(JSON.stringify(sent.at(-1))).not.toContain('signature');
  });
});
