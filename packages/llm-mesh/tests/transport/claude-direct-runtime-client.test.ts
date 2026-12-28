import { describe, expect, it, vi } from 'vitest';
import { AnthropicAdapter, ClaudeDirectRuntimeClient, type GenerateRequest, type StreamEvent } from '../../src/index.js';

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
async function collect(response: Response, input = request) {
  const events: StreamEvent[] = [];
  for await (const part of await adapter(async () => response).stream(input)) events.push(part);
  return events;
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

  it('fails on truncation, provider errors and caller abort, cancelling a pending reader', async () => {
    await expect(collect(sse(textFrames))).rejects.toMatchObject({ status: 502 });
    await expect(collect(sse([start, { type: 'error', error: 'private' }]))).rejects.toMatchObject({ status: 502 });
    const signal = new AbortController();
    const cancel = vi.fn();
    const stream = await adapter(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encode(textFrames)); }, cancel,
    }))).stream({ ...request, signal: signal.signal });
    const it = stream[Symbol.asyncIterator]();
    await it.next();
    const pending = it.next();
    signal.abort('private');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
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
