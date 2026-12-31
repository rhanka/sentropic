import { describe, expect, it, vi } from 'vitest';
import { AnthropicAdapter, ClaudeDirectRuntimeClient, type GenerateRequest, type StreamEvent, type StreamRequest } from '../../src/index.js';

const auth = {
  type: 'account-transport', provider: 'claude-code', accountId: 'one', accessToken: 'access',
  refreshToken: 'private', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  metadata: { authClientConfigVersion: 'claude-direct-v1-' + 'a'.repeat(64),
    enrollmentMethod: 'browser', scopes: ['user:inference'] },
} as const;
const tool = { type: 'function', name: 'read', inputSchema: { type: 'object' }, metadata: { private: true } } as const;
const request: GenerateRequest = {
  modelId: 'claude-sonnet-5', providerId: 'anthropic', tools: [tool], maxOutputTokens: 512,
  messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'one' }],
  metadata: { userId: 'private' }, auth, reasoning: { effort: 'high' },
};
const message = { id: 'msg_test', type: 'message', role: 'assistant', model: request.modelId,
  usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 5, private: 'hidden' } };
const adapter = (fetch: typeof globalThis.fetch) =>
  new AnthropicAdapter({ client: new ClaudeDirectRuntimeClient({ fetch }) });
const block = { type: 'tool_use', id: 'call_1', name: 'read', input: { page: 3 } };
const start = { type: 'message_start', message };
const delta = (stop_reason: string) => ({ type: 'message_delta', delta: { stop_reason } });
const stop = { type: 'message_stop' };
const textFrames = [
  start, { type: 'ping' }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi 🍉' } },
  { type: 'content_block_stop', index: 0 },
];
const encode = (frames: unknown[]) =>
  new TextEncoder().encode(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\r\n\r\n').join(''));
const sse = (frames: unknown[]) => new Response(new ReadableStream({
  start(controller) {
    for (const byte of encode(frames)) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  },
}));
async function collect(response: Response, input: StreamRequest = request) {
  const events: StreamEvent[] = [];
  for await (const part of await adapter(async () => response).stream(input)) events.push(part);
  return events;
}

async function expectSafeError(pending: Promise<unknown>, expected: object) {
  const error = await pending.catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject(expected);
  expect(String(error) + JSON.stringify(error)).not.toContain('private');
}

describe('Claude direct Messages', () => {
  it('projects tools, reasoning and results while excluding private fields and CLI headers', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      Response.json({ ...message, content: [block], stop_reason: 'tool_use' }));
    const client = adapter(fetch);
    const result = await client.generate(request);
    expect(result).toMatchObject({ finishReason: 'tool_calls', toolCalls: [{ arguments: { page: 3 } }],
      usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } });
    expect(JSON.stringify(result)).not.toContain('hidden');
    expect(fetch.mock.calls[0]).toMatchObject(['https://api.anthropic.com/v1/messages',
      { method: 'POST', redirect: 'error', credentials: 'omit' }]);
    const init = fetch.mock.calls[0][1]!;
    expect(init.headers).toEqual({ Authorization: 'Bearer access', 'User-Agent': '@sentropic/llm-mesh', 'anthropic-version': '2026-10-21',
      'Content-Type': 'application/json' });
    expect(JSON.parse(String(init.body))).toMatchObject({ max_tokens: 512, stream: false,
      output_config: { effort: 'high' }, system: [{ type: 'text', text: 'system' }],
      tools: [{ name: 'read', input_schema: tool.inputSchema }] });
    expect(init.body).not.toMatch(/private|access/);
    await client.generate({ ...request, messages: [...request.messages, result.message,
      { role: 'tool', content: '', toolResult: { toolCallId: 'call_1', output: 'value' } }] });
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).messages.slice(1)).toEqual([
      { role: 'assistant', content: [block] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'value' }] },
    ]);
  });

  it('assembles split UTF-8, tool input and cumulative usage exactly once', async () => {
    const events = await collect(sse([...textFrames,
      { type: 'content_block_start', index: 1, content_block: { ...block, input: {} } },
      ...['{"page":', '3}'].map(partial_json => ({
        type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json },
      })),
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } },
      { type: 'message_stop' },
    ]));
    expect(events).toMatchObject([
      { type: 'content_delta', data: { delta: 'Hi 🍉' } },
      { type: 'tool_call_start', data: { arguments: { page: 3 }, inputState: 'complete' } },
      { type: 'done', data: { finishReason: 'tool_calls', usage: { totalTokens: 11 } } },
    ]);
  });

  it.each([
    ['refusal', 'content_filter'], ['max_tokens', 'length'], ['model_context_window_exceeded', 'length'],
  ])('maps %s in JSON and SSE without disclosing thinking', async (reason, finishReason) => {
    const content = [{ type: 'thinking', thinking: 'private', signature: 'private' },
      { type: 'redacted_thinking', data: 'private' }];
    const result = await adapter(async () => Response.json({ ...message, content, stop_reason: reason })).generate(request);
    expect(result).toMatchObject({ text: '', finishReason });
    const events = await collect(sse([start,
      { type: 'content_block_start', index: 0, content_block: content[0] },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'private' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: content[1] },
      { type: 'content_block_stop', index: 1 }, delta(reason), stop]));
    expect(events).toMatchObject([{ type: 'done', data: { finishReason } }]);
    expect(JSON.stringify([result, events])).not.toContain('private');
  });

  it('completes a zero-argument tool call without input deltas', async () => {
    const events = await collect(sse([start,
      { type: 'content_block_start', index: 0, content_block: { ...block, input: {} } },
      { type: 'content_block_stop', index: 0 }, delta('tool_use'), stop]));
    expect(events).toMatchObject([
      { type: 'tool_call_start', data: { name: 'read', arguments: {}, argumentsText: '{}', inputState: 'complete' } },
      { type: 'done', data: { finishReason: 'tool_calls' } },
    ]);
  });

  it('fails on truncation, provider errors and caller abort, cancelling a pending reader', async () => {
    await expect(collect(sse(textFrames))).rejects.toMatchObject({ status: 502 });
    await expect(collect(sse([...textFrames, delta('end_turn')]))).rejects.toMatchObject({ status: 502 });
    await expectSafeError(collect(sse([start, { type: 'error', error: 'private' }])), { status: 502 });
    const signal = new AbortController();
    const cancel = vi.fn();
    const stream = await adapter(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encode(textFrames)); }, cancel,
    }))).stream({ ...request, signal: signal.signal });
    const it = stream[Symbol.asyncIterator]();
    await it.next();
    const pending = it.next();
    signal.abort('private');
    await expectSafeError(pending, { name: 'AbortError' });
    expect(cancel).toHaveBeenCalled();
  });

  it('rejects unsupported options and invalid blocks before contacting the provider', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = adapter(fetch);
    const invalid: Partial<GenerateRequest>[] = [
      { temperature: 0 }, { topP: 1 }, { providerOptions: {} }, { responseFormat: { type: 'json-object' } },
      { reasoning: { effort: 'none' } }, { reasoning: { effort: 'high', budgetTokens: 100 } },
      { reasoning: { effort: 'high', summary: 'auto' } }, { reasoning: { effort: 'low', enabled: true } },
      { messages: [{ role: 'user', content: [{ type: 'text', text: '' }] }] },
      { messages: [{ role: 'user', content: [{ type: 'image', url: 'https://example.org/private' }] }] },
      { tools: [tool, tool] }, { toolChoice: { type: 'tool', name: 'unknown' } }, { maxOutputTokens: 0 },
    ];
    for (const options of invalid) {
      await expect(client.generate({ ...request, ...options })).rejects.toThrow('Unsupported Claude Messages request');
    }
    const stream = await client.stream({ ...request, previousResponseId: 'private' });
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow('Unsupported Claude Messages request');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends only type for tool_choice none and refuses mismatched pinned model IDs', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      ...message, model: 'claude-sonnet-5-20261001', content: [], stop_reason: 'end_turn',
    }));
    await expect(adapter(fetch).generate({ ...request, toolChoice: 'none', parallelToolCalls: false }))
      .rejects.toMatchObject({ status: 502 });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).tool_choice).toEqual({ type: 'none' });
    await expect(collect(sse([{ ...start, message: { ...message, model: 'claude-opus-5' } },
      delta('end_turn'), stop]))).rejects.toMatchObject({ status: 502 });
  });

  it('bounds JSON responses even when there is no content length', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...message, content: [], stop_reason: 'end_turn' })));
        controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(32));
      },
      cancel,
    });
    await expectSafeError(adapter(async () => new Response(body)).generate(request), { status: 502 });
    expect(cancel).toHaveBeenCalled();
  });

  it('rejects subscription and key sources, then reports only status on refusal without retries', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response('private', { status: 403 }));
    for (const source of [{ ...auth, metadata: { ...auth.metadata, authClientConfigVersion: 'claude-code-oauth' } },
      { ...auth, metadata: { ...auth.metadata, scopes: ['openid'] } }, { ...auth, provider: 'muse' },
      { ...auth, accessToken: 'sk-ant-api03-secret' }, { ...auth, expiresAt: 'invalid' },
      { type: 'direct-token' as const, token: 'key' }]) {
      await expect(adapter(fetch).generate({ ...request, auth: source })).rejects.toMatchObject({ status: 401 });
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(adapter(fetch).generate(request)).rejects.toMatchObject({ status: 403,
      message: 'Native Anthropic Messages request failed' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
