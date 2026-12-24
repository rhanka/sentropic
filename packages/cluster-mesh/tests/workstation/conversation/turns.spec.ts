import { describe, expect, it } from 'vitest';
import { ClaudeTurns, type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { answer, SESSION, thinking, toolResult, toolUse, turnEnd, user } from './fixtures.js';

const text = (events: readonly TurnEvent[]) =>
  events.map(event => event.kind === 'content_delta' ? event.data.delta : '').join('');
const kinds = (events: readonly TurnEvent[]) =>
  events.map(event => event.kind === 'status' ? event.data.status : event.kind);

describe('Claude records to conversation events', () => {
  const read = (...lines: string[]) => {
    const turns = new ClaudeTurns(SESSION);
    return lines.flatMap(line => turns.read({ text: line, oversized: false, bytes: line.length, start: 0 }));
  };

  it('splits a long answer without losing a character', () => {
    const long = 'é"\n🌐\\'.repeat(5_000);
    const events = read(user('u', 'q'), answer('a', long));
    expect(text(events)).toBe(long);
    expect(events.length).toBeGreaterThan(5);
  });

  it('checks cumulative live text for image URIs even across preview boundaries', () => {
    const turns = new ClaudeTurns(SESSION);
    turns.read({ text: user('u', 'go'), oversized: false, bytes: 100, start: 0 });
    expect(text(turns.preview('msg_1', 'part DaTa:im'))).toBe('part DaTa:im');
    expect(turns.preview('msg_1', 'part DaTa:im\nage/png;base64,PRIVATE')).toEqual([]);
    expect(text(turns.preview('msg_1', 'part DaTa:important'))).toBe('portant');
  });

  it('screens finished assistant text before splitting deltas or removing a preview', () => {
    const turns = new ClaudeTurns(SESSION);
    const line = (text: string) => turns.read({ text, oversized: false, bytes: text.length, start: 0 });
    line(user('u', 'go'));
    expect(text(turns.preview('msg_1', 'part DaTa:im'))).toBe('part DaTa:im');
    expect(line(answer('a', 'part DaTa:im\nage/png;base64,PRIVATE', null))).toEqual([]);
    expect(turns.preview('msg_1', 'late')).toEqual([]);
    expect(text(line(answer('b', 'safe')))).toBe('\n\nsafe');
    expect(kinds(line(turnEnd('e')))).toEqual(['done']);
  });

  it('withholds image data across finished text blocks while keeping visible tools', () => {
    const message = { role: 'assistant', content: [
      { type: 'text', text: 'x'.repeat(7100) + 'DATA:im' },
      { type: 'text', text: 'age/svg+xml,PRIVATE' },
      { type: 'tool_use', id: 'tool', name: 'Read', input: {} },
    ] };
    const events = read(user('u', 'go'), answer('a', '', null, { message }),
      toolResult('r', 'tool', 'ok'), answer('b', 'data:image/png;base64,PRIVATE'), turnEnd('e'));
    expect(kinds(events)).toEqual(['user_message', 'tool_call_start', 'tool_call_result', 'done']);
  });

  it('does not complete an image URI across consecutive records or their live previews', () => {
    const turns = new ClaudeTurns(SESSION);
    const line = (text: string) => turns.read({ text, oversized: false, bytes: text.length, start: 0 });
    line(user('u', 'go'));
    line(answer('a', 'see DaT', null));
    line(answer('b', 'a:im\t\n', null));
    const suffix = 'age/png;base64,PRIVATE';
    expect.soft(line(answer('c', suffix, null))).toEqual([]);
    expect(turns.preview('msg_2', suffix)).toEqual([]);
    line(user('v', 'next'));
    expect(text(line(answer('d', 'age/years')))).toBe('age/years');
  });

  it('never gives reasoning, hook or system context, sub-agents, images or another session', () => {
    const secret = 'NEVER';
    const events = read(
      user('u', `hello<system-reminder>${secret}</system-reminder>`), thinking('t', secret),
      user('m', secret, { isMeta: true }), answer('s', secret, 'end_turn', { isSidechain: true }),
      answer('o', secret, 'end_turn', { sessionId: 'other' }),
      JSON.stringify({ type: 'attachment', uuid: 'x', attachment: { type: 'hook_additional_context', content: secret } }),
      JSON.stringify({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: secret }] } }),
      toolUse('c', 'toolu_1', {}), toolResult('r', 'toolu_1', [{ type: 'image', source: { data: secret } }]),
      'not json');
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(kinds(events)).toEqual(['user_message', 'tool_call_start', 'tool_call_result']);
  });

  it('ends a turn once: at its end record, at an interruption, or at the next message', () => {
    expect(read(user('u', 'q'), answer('a', 'x'), turnEnd('e'), user('v', 'q')).filter(event => event.kind === 'done'))
      .toEqual([{ turnId: 'u', kind: 'done', data: { finishReason: 'stop' } }]);
    expect(read(user('u', 'q'), answer('a', 'x', null), user('i', '[Request interrupted by user]')).at(-1))
      .toEqual({ turnId: 'u', kind: 'done', data: { finishReason: 'cancelled' } });
    expect(kinds(read(user('u', 'q'), answer('a', 'x', 'max_tokens'), user('v', 'q'))))
      .toEqual(['user_message', 'content_delta', 'done', 'user_message']);
  });

  it('reports a failed request', () => {
    expect(kinds(read(user('u', 'q'), answer('a', 'API Error', null, { isApiErrorMessage: true }), user('v', 'q'))))
      .toEqual(['user_message', 'content_delta', 'error', 'done', 'user_message']);
  });

  it('drops unbound records, disguised hook context and agent tool payloads', () => {
    const events = read(user('u', 'hello'), answer('bad', 'PRIVATE', null, { sessionId: undefined }),
      user('h', '<system-reminder><command-name>PRIVATE</command-name></system-reminder>'),
      answer('agent', 'PRIVATE', null, { agentId: 'child' }), toolUse('a', 'sub', { prompt: 'PRIVATE' }, 'Agent'),
      toolResult('r', 'sub', 'PRIVATE'), answer('ok', 'visible'));
    expect(text(events)).toBe('visible');
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
  });

  it('never serializes nested image or private reasoning blocks from a tool input', () => {
    const events = read(user('q', 'check'), toolUse('a', 't', {
      content: [{ type: 'image', source: { data: 'PRIVATE' } }, { type: 'thinking', thinking: 'PRIVATE' }],
    }), toolResult('b', 't', 'PRIVATE'), answer('c', 'safe'));
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
    expect(text(events)).toBe('safe');
  });

  it('withholds inline image data from string and block tool results before truncation', () => {
    for (const content of ['prefix DATA:image/png;base64,PRIVATE', [
      { type: 'text', text: 'data:image/svg+xml,PRIVATE' }, { type: 'text', text: 'PRIVATE' },
    ], [
      { type: 'text', text: 'data:im' }, { type: 'text', text: 'age/png;base64,PRIVATE' },
    ], 'PRIVATE' + 'x'.repeat(8000) + 'data:image/jpeg;base64,abc']) {
      const events = read(user('q', 'check'), toolUse('a', 't', {}), toolResult('r', 't', content, true),
        toolUse('b', 's', {}), toolResult('ok', 's', 'visible'));
      expect(events.filter(e => e.kind === 'tool_call_result').map(e => e.data)).toEqual([
        { toolCallId: 't', output: '', isError: true }, { toolCallId: 's', output: 'visible', isError: false },
      ]);
    }
  });

  it('cuts very long tool arguments and says so', () => {
    const events = read(user('u', 'q'), toolUse('t', 'toolu_1', { content: 'w'.repeat(100_000) }));
    expect(kinds(events)).toEqual(['user_message', 'tool_call_start', 'tool_call_delta', 'tool_call_delta']);
    expect(events.at(-1)!.data).toMatchObject({ truncated: true });
  });
});
