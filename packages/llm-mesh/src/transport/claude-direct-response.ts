import type { GenerateRequest, GenerateResponse } from '../generation.js';
import { NativeMessagesUpstreamError } from '../native-messages.js';
import type { DoneEvent, FinishReason, TokenUsage } from '../streaming.js';
import type { ToolCall } from '../tools.js';

export const protocolError = () => new NativeMessagesUpstreamError({ status: 502, code: 'native_protocol_error' });

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw protocolError();
  return value as Record<string, unknown>;
}

function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw protocolError();
  return value;
}

function usageOf(raw: Record<string, unknown>): TokenUsage | undefined {
  const usage: TokenUsage = {};
  if (raw.input_tokens !== undefined) {
    usage.inputTokens = tokenCount(tokenCount(raw.input_tokens) + tokenCount(raw.cache_read_input_tokens ?? 0)
      + tokenCount(raw.cache_creation_input_tokens ?? 0));
  }
  if (raw.output_tokens !== undefined) usage.outputTokens = tokenCount(raw.output_tokens);
  if (usage.outputTokens !== undefined && usage.inputTokens !== undefined) {
    usage.totalTokens = tokenCount(usage.inputTokens + usage.outputTokens);
  }
  return Object.keys(usage).length ? usage : undefined;
}

function finishReason(stop: unknown, calls: number): FinishReason {
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') return 'length';
  if (stop === 'refusal') return 'content_filter';
  if (stop === 'tool_use' && calls) return 'tool_calls';
  if (!calls && (stop === 'end_turn' || stop === 'stop_sequence')) return 'stop';
  throw protocolError();
}

/** Shared JSON and SSE projection. Never relay raw usage, private thinking or provider errors. */
export class ClaudeMessage {
  readonly id: string;
  readonly calls: ToolCall[] = [];
  private usage: Record<string, unknown>;

  constructor(private readonly request: GenerateRequest, message: Record<string, unknown>) {
    if (message.type !== 'message' || message.role !== 'assistant' || typeof message.id !== 'string'
      || !message.id || (message.model !== undefined && message.model !== request.modelId)) throw protocolError();
    this.id = message.id;
    this.usage = message.usage === undefined ? {} : record(message.usage);
  }

  tool(block: Record<string, unknown>): ToolCall {
    const { id, name } = block;
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name
      || this.calls.some(call => call.toolCallId === id)
      || !this.request.tools?.some(tool => tool.name === name)) throw protocolError();
    const input = record(block.input);
    const call: ToolCall = { toolCallId: id, providerCallId: id, name, arguments: input,
      argumentsText: JSON.stringify(input), inputState: 'complete' };
    this.calls.push(call);
    return call;
  }

  done(stop: unknown, finalUsage?: unknown): DoneEvent {
    // message_delta contains cumulative counters. Preserve the initial cache breakdown.
    const usage = usageOf({ ...this.usage, ...(finalUsage === undefined ? {} : record(finalUsage)) });
    return { type: 'done', data: {
      providerId: 'anthropic', modelId: this.request.modelId, responseId: this.id,
      finishReason: finishReason(stop, this.calls.length), ...(usage ? { usage } : {}),
    } };
  }
}

export function decodeClaudeMessage(request: GenerateRequest, raw: unknown): GenerateResponse {
  const message = record(raw);
  const decoder = new ClaudeMessage(request, message);
  if (!Array.isArray(message.content)) throw protocolError();
  let text = '';
  for (const item of message.content) {
    const block = record(item);
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'tool_use') decoder.tool(block);
    else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') throw protocolError();
  }
  const { usage, finishReason } = decoder.done(message.stop_reason).data;
  return {
    id: decoder.id, providerId: 'anthropic', modelId: request.modelId!, text,
    message: { role: 'assistant', content: text, ...(decoder.calls.length ? { toolCalls: decoder.calls } : {}) },
    toolCalls: decoder.calls, finishReason: finishReason!, ...(usage ? { usage } : {}),
  };
}
