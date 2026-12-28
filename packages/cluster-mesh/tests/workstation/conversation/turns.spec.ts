import { describe, expect, it } from 'vitest';
import { ClaudeTurns, type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { answer, sample, SESSION, thinking, toolResult, toolUse, turnEnd, user } from './fixtures.js';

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
    turns.read({ text: user('u', 'go', { promptId: 'prompt-1' }), oversized: false, bytes: 100, start: 0 });
    expect(text(turns.preview(sample('part DaTa:im')))).toBe('part ');
    expect(turns.preview(sample('part DaTa:im\nage/png;base64,PRIVATE'))).toEqual([]);
    expect(text(turns.preview(sample('part DaTa:important ')))).toBe('DaTa:important ');
  });

  it('screens finished assistant text before splitting deltas or removing a preview', () => {
    const turns = new ClaudeTurns(SESSION);
    const line = (text: string) => turns.read({ text, oversized: false, bytes: text.length, start: 0 });
    line(user('u', 'go', { promptId: 'prompt-1' }));
    expect(text(turns.preview(sample('part DaTa:im')))).toBe('part ');
    expect(kinds(line(answer('a', 'part DaTa:im\nage/png;base64,PRIVATE', null)))).toEqual(['gap']);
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
    line(user('u', 'go', { promptId: 'prompt-1' }));
    line(answer('a', 'see DaT', null));
    line(answer('b', 'a:im\t\n', null));
    const suffix = 'age/png;base64,PRIVATE';
    expect(turns.preview(sample(suffix + ' '))).toEqual([]);
    expect.soft(line(answer('c', suffix, null))).toEqual([]);
    expect(turns.preview(sample(suffix + ' '))).toEqual([]);
    line(user('v', 'next'));
    expect(text(line(answer('d', 'age/years')))).toBe('age/years');
  });

  it('advances past withheld text before checking the next finished block', () => {
    const events = read(user('u', 'go'), answer('a', 'see DaTa:im', null),
      answer('b', 'age/png;base64,PRIVATE', null), answer('c', 'age/years'), turnEnd('end'));
    expect(text(events)).toContain('age/years');
    expect(text(events)).not.toContain('PRIVATE');
    expect(text(events).replace(/[\r\t\n]/g, '')).not.toMatch(/data:image\//i);
    expect(kinds(events)).toEqual(['user_message', 'content_delta', 'content_delta', 'done']);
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

  it('drops only the exact synthetic resume response', () => {
    const line = (text: string, model = '<synthetic>') => answer('a', '', null, {
      message: { role: 'assistant', model, content: [{ type: 'text', text }] },
    });
    const phrase = 'No response requested.';
    expect(read(line(phrase))).toEqual([]);
    expect(text(read(line(phrase, 'model')))).toBe(phrase);
    expect(text(read(line(phrase + ' ')))).toBe(phrase + ' ');
    expect(text(read(line('API Error')))).toBe('API Error');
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

  // Claude Code 2.1.357 dispatches a virtual call with its own id. Only the
  // user record has both the empty result and the host's matching block.
  const call = (id: string, name = 'Read') => JSON.stringify({
    ...JSON.parse(toolUse('call', id, name === 'Read' ? { file_path: 'test.js' } : { command: 'ls' }, name)),
    isVirtual: true, visibleToRemoteClients: true, ranByToolUseId: 'toolu_parent',
  });
  const result = (id: string, content: unknown, is_error = false) =>
    ({ type: 'tool_result', tool_use_id: id, content, is_error });
  const hosted = (id: string, hostContent: unknown, more = {}) => user('r', '', {
    isVirtual: true, visibleToRemoteClients: true, toolResultScreened: false,
    message: { role: 'user', content: [result(id, '')] }, hostContent, ...more,
  });
  const outputs = (...lines: string[]) => read(user('q', 'check'), ...lines)
    .filter(e => e.kind === 'tool_call_result').map(e => e.data);

  it('pairs virtual Read and Bash outputs once, keeping direct results and failures', () => {
    const file = '1\tline one\n2\tline two\n3\t';
    expect(outputs(call('repl_a'), call('repl_b', 'Bash'),
      hosted('repl_b', [result('repl_b', 'a.js\nb.js')]), hosted('repl_a', [result('repl_a', file)]),
      hosted('repl_a', [result('repl_a', 'duplicate')]), call('repl_c', 'Bash'),
      toolResult('r3', 'repl_c', 'Exit code 1', true), toolUse('t', 'direct', {}, 'Read'),
      hosted('direct', [result('direct', 'PRIVATE')], { message: { role: 'user', content: [result('direct', file)] } }),
    )).toEqual([
      { toolCallId: 'repl_b', output: 'a.js\nb.js', isError: false },
      { toolCallId: 'repl_a', output: file, isError: false },
      { toolCallId: 'repl_c', output: 'Exit code 1', isError: true },
      { toolCallId: 'direct', output: file, isError: false },
    ]);
  });

  it('screens before the same escaped byte cut for either source', () => {
    const file = '1\t🌐\n'.repeat(1_500);
    const raw = '<system-reminder>PRIVATE</system-reminder>' + file;
    const direct = outputs(call('t'), toolResult('r', 't', raw));
    expect(outputs(call('t'), hosted('t', [result('t', raw)]))).toEqual(direct);
    expect(direct[0]).toMatchObject({ truncated: true, originalBytes: Buffer.byteLength(file) });
    expect(JSON.stringify(direct)).not.toContain('PRIVATE');
  });

  it('withholds unknown, ambiguous, hidden or screened results without revealing host metadata', () => {
    const hidden = result('t', 'PRIVATE');
    const blocks = [{ type: 'text', text: 'DaTa:im' }, { type: 'text', text: 'age/png,PRIVATE' }];
    for (const line of [
      hosted('t', hidden), hosted('t', [result('other', 'PRIVATE')]), hosted('t', [hidden, hidden]),
      hosted('t', [hidden], { toolResultScreened: true }), hosted('t', [hidden], { visibleToRemoteClients: false }),
      hosted('t', [{ ...hidden, agentId: 'child' }]), hosted('t', [{ ...hidden, is_error: 'unknown' }]),
      hosted('t', [result('t', [{ type: 'text', text: 'PRIVATE', isMeta: true }])]),
      hosted('t', [result('t', [{ type: 'text', text: '<hook-additional-context>' },
        { type: 'text', text: 'PRIVATE</hook-additional-context>' }])]),
      hosted('t', [result('t', blocks)]), hosted('t', [result('t', 'PRIVATE' + 'x'.repeat(8000) + 'data:image/png')]),
      hosted('t', [result('t', [{ type: 'image', source: 'PRIVATE' }])]),
      hosted('t', [hidden], { message: { role: 'user', content: [result('t', { unknown: 'PRIVATE' })] } }),
      user('r', '', { message: { role: 'user', content: [{ ...hidden, is_error: 'unknown' }] } }),
      toolResult('r', 't', [{ type: 'unknown', text: 'PRIVATE' }]),
    ]) expect(outputs(call('t'), line)).toEqual([{ toolCallId: 't', output: '[Result withheld]', isError: false }]);
    expect(outputs(toolUse('a', 't', {}, 'Agent'), hosted('t', [hidden]), hosted('other', [hidden]))).toEqual([]);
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
        { toolCallId: 't', output: '[Result withheld]', isError: true }, { toolCallId: 's', output: 'visible', isError: false },
      ]);
    }
  });

  it('cuts very long tool arguments and says so', () => {
    const events = read(user('u', 'q'), toolUse('t', 'toolu_1', { content: 'w'.repeat(100_000) }));
    expect(kinds(events)).toEqual(['user_message', 'tool_call_start', 'tool_call_delta', 'tool_call_delta']);
    expect(events.at(-1)!.data).toMatchObject({ truncated: true });
  });
});

it('leaves native bare picker commands out of the conversation', () => {
  const turns = new ClaudeTurns(SESSION);
  const native = { rowSource: 'local', entrypoint: 'cli', version: '2.1.358', promptId: 'fixture' };
  const read = (text: string) => turns.read({ text, bytes: text.length, start: 0, oversized: false });
  expect(read(user('picker', '<command-name>/effort</command-name>\n            <command-message>effort</command-message>\n            <command-args></command-args>', native))).toEqual([]);
  expect(kinds(read(user('ordinary', 'ordinary prompt')))).toEqual(['user_message']);
});
