import { getSecretAuthMaterial } from '../auth.js';
import { getModelProfile } from '../catalog.js';
import type { GenerateRequest, GenerateResponse, StreamRequest, StreamResult } from '../generation.js';
import type { MistralAdapterClient } from '../adapters.js';
import type { LlmMeshMessage } from '../messages.js';
import type { ProviderRuntimeContext } from '../registry.js';
import { requalifyResponseToolName, responsesCarrierOf } from '../responses-wire.js';
import type { FinishReason, StreamEvent, TokenUsage } from '../streaming.js';
import type { ToolCall } from '../tools.js';

/** Canonical terminal reason: provider finish_reason wins over inference (spec §16.4). */
const terminalFinish = (args: {
  sawToolCalls: boolean; rawFinish?: string; sawText: boolean; sawCleanEnd?: boolean;
}): FinishReason => {
  if (args.sawToolCalls || args.rawFinish === 'tool_calls') return 'tool_calls';
  if (args.rawFinish === 'stop') return 'stop';
  if (args.rawFinish === 'length') return 'length';
  if (args.rawFinish === 'content_filter') return 'content_filter';
  // Spec §16.4 (R4-MIN-3): a stream that ends without finish_reason is a
  // proven completion only behind the SSE clean terminator (`[DONE]`). A
  // truncated close after text is `unknown`, never a `stop` success.
  return args.sawText && args.sawCleanEnd ? 'stop' : 'unknown';
};

/** Latest string `choices[0].finish_reason` on a Chat JSON/SSE payload, if any. */
const rawFinishOf = (payload: unknown): string | undefined => {
  if (!payload || typeof payload !== 'object') return undefined;
  const choices = (payload as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0];
  if (!first || typeof first !== 'object') return undefined;
  const reason = (first as Record<string, unknown>).finish_reason;
  return typeof reason === 'string' && reason ? reason : undefined;
};

/** Decode OpenAI Chat `message.tool_calls` — malformed entries are skipped, never fatal (spec §16.3). */
const extractToolCalls = (message: unknown): ToolCall[] => {
  if (!message || typeof message !== 'object') return [];
  const calls = (message as Record<string, unknown>).tool_calls;
  if (!Array.isArray(calls)) return [];
  const decoded: ToolCall[] = [];
  for (const entry of calls) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const fn = record.function && typeof record.function === 'object'
      ? (record.function as Record<string, unknown>)
      : {};
    if (typeof record.id !== 'string' || typeof fn.name !== 'string') continue;
    decoded.push({
      toolCallId: record.id,
      providerCallId: record.id,
      name: fn.name,
      argumentsText: typeof fn.arguments === 'string' ? fn.arguments : '',
    });
  }
  return decoded;
};

/** Decode OpenAI Chat SSE `choices[].delta.tool_calls[]` fragments keyed by stream index. */
const extractToolDeltas = (raw: unknown): Array<{ index: number; id?: string; name?: string; fragment: string }> => {
  if (!raw || typeof raw !== 'object') return [];
  const choices = (raw as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return [];
  const delta = (choices[0] as Record<string, unknown>)?.delta;
  if (!delta || typeof delta !== 'object') return [];
  const calls = (delta as Record<string, unknown>).tool_calls;
  if (!Array.isArray(calls)) return [];
  const out: Array<{ index: number; id?: string; name?: string; fragment: string }> = [];
  for (const entry of calls) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const index = typeof record.index === 'number' ? record.index : out.length;
    const fn = record.function && typeof record.function === 'object'
      ? (record.function as Record<string, unknown>)
      : {};
    const name = typeof fn.name === 'string' && fn.name ? fn.name : undefined;
    const id = typeof record.id === 'string' && record.id ? record.id : undefined;
    const fragment = typeof fn.arguments === 'string' ? fn.arguments : '';
    if (!id && !name && !fragment) continue;
    out.push({ index, id, name, fragment });
  }
  return out;
};

export interface MistralRuntimeClientOptions {
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly originator?: string;
  readonly userAgent?: string;
}

// Serving wire facts [DOCUMENTED] from the Mistral API reference
// (api.mistral.ai, OpenAI-compatible chat completions): POST
// /v1/chat/completions, Authorization: Bearer <api_key>, request body
// { model, messages, stream?, tools?, tool_choice?, max_tokens?,
// temperature?, top_p? }, non-stream response
// { id, choices: [{ message: { content } }], usage },
// SSE chunks { choices: [{ delta: { content } }], usage? }.
// The mistral-vibe account transport mints a regular Mistral API key
// (long-lived, billed against the signed-in plan's Vibe Code quota), so the
// runtime credential is that key as the Bearer token.
const MISTRAL_DEFAULT_BASE_URL = 'https://api.mistral.ai';
const MISTRAL_SERVING_PATH = '/v1/chat/completions';
const MISTRAL_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

const resolveMistralReasoningEffort = (modelId: string, effort: string | undefined): string | undefined => {
  if (!effort || effort === 'none') return undefined;
  const supported = getModelProfile('mistral', modelId)?.capabilities.reasoning.supportedEfforts;
  if (!supported || supported.length === 0) return effort;
  if (supported.includes(effort as (typeof supported)[number])) return effort;
  const requestedIndex = MISTRAL_EFFORT_LADDER.indexOf(effort as (typeof MISTRAL_EFFORT_LADDER)[number]);
  if (requestedIndex < 0) return supported[0];
  for (let index = requestedIndex; index >= 0; index -= 1) {
    const candidate = MISTRAL_EFFORT_LADDER[index]!;
    if (supported.includes(candidate)) return candidate;
  }
  return supported[0];
};

// [MEASURED] api.mistral.ai enforces a strict chat message schema (live 422
// extra_forbidden on body.messages[0].user.metadata): the gateway's canonical
// ingress attaches mesh-internal metadata to every message, which Meta
// tolerates but Mistral rejects. Project each mesh message onto the
// documented wire fields (role/content/name/tool_calls/tool_call_id) and drop
// everything else. The 'developer' role has no Mistral wire slot and maps to
// 'system'. Image parts map to the OpenAI-compat image_url shape; file parts
// have no documented chat-completions slot and are omitted (not silently
// re-encoded); provider-originated reasoning history is not a wire input.
type WireContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

// Canonical ToolChoice uses { type: 'tool' }; the Chat Completions wire
// takes the nested OpenAI shape { type: 'function', function: { name } }
// (spec §16.4) — the flat { type: 'function', name } form is Responses-only.
// Strings pass through untouched.
const openAiToolChoice = (choice: GenerateRequest['toolChoice']): unknown =>
  choice && typeof choice === 'object' && choice.type === 'tool'
    ? { type: 'function', function: { name: choice.name } }
    : choice;

const toWireMessage = (message: LlmMeshMessage): Record<string, unknown> => {
  const rawContent = typeof message.content === 'string'
    ? message.content
    : message.content
        .map((part): WireContentPart | null => {
          if (part.type === 'text') return { type: 'text', text: part.text };
          if (part.type === 'reasoning') return null;
          if (part.type === 'image') {
            const url = part.url ?? `data:${part.mediaType ?? 'image/png'};base64,${part.data ?? ''}`;
            return { type: 'image_url', image_url: { url } };
          }
          return null;
        })
        .filter((part): part is WireContentPart => part !== null);
  const content = Array.isArray(rawContent) && rawContent.length === 0 ? '' : rawContent;
  const wire: Record<string, unknown> = {
    role: message.role === 'developer' ? 'system' : message.role,
    content,
  };
  if (message.name !== undefined) wire.name = message.name;
  if (message.role === 'assistant' && message.toolCalls?.length) {
    wire.tool_calls = message.toolCalls.map((call) => ({
      id: call.toolCallId,
      type: 'function' as const,
      function: { name: call.name, arguments: call.argumentsText },
    }));
  }
  if (message.role === 'tool' && message.toolResult) {
    wire.tool_call_id = message.toolResult.toolCallId;
  }
  return wire;
};

const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

const numOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const extractContentParts = (content: unknown): { text: string; reasoning: string } => {
  if (typeof content === 'string') return { text: content, reasoning: '' };
  if (!Array.isArray(content)) return { text: '', reasoning: '' };
  let text = '';
  let reasoning = '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') {
      text += record.text;
    } else if (record.type === 'thinking' && Array.isArray(record.thinking)) {
      for (const inner of record.thinking) {
        if (!inner || typeof inner !== 'object') continue;
        const entry = inner as Record<string, unknown>;
        if (entry.type === 'text' && typeof entry.text === 'string') reasoning += entry.text;
      }
    }
  }
  return { text, reasoning };
};

const extractContent = (payload: unknown): { text: string; reasoning: string } => {
  if (typeof payload === 'string') return { text: payload, reasoning: '' };
  if (!payload || typeof payload !== 'object') return { text: '', reasoning: '' };
  const choices = (payload as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return { text: '', reasoning: '' };
  const first = choices[0];
  if (!first || typeof first !== 'object') return { text: '', reasoning: '' };
  const message = (first as Record<string, unknown>).message;
  if (message && typeof message === 'object') {
    const parts = extractContentParts((message as Record<string, unknown>).content);
    if (parts.text || parts.reasoning) return parts;
  }
  const delta = (first as Record<string, unknown>).delta;
  if (typeof delta === 'string' && delta) return { text: delta, reasoning: '' };
  if (delta && typeof delta === 'object') {
    return extractContentParts((delta as Record<string, unknown>).content);
  }
  return { text: '', reasoning: '' };
};

const extractUsage = (payload: unknown): TokenUsage | undefined => {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const usage = record.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const inputTokens = numOf(u.prompt_tokens) ?? numOf(u.input_tokens);
  const outputTokens = numOf(u.completion_tokens) ?? numOf(u.output_tokens);
  const totalTokens = numOf(u.total_tokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
};

const parseSseJson = async function* (
  body: ReadableStream<Uint8Array>,
  state?: { sawCleanEnd?: boolean },
): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const payload = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n');
        if (payload === '[DONE]') {
          if (state) state.sawCleanEnd = true;
        } else if (payload) {
          try {
            yield JSON.parse(payload);
          } catch {
            yield payload;
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
};

export class MistralRuntimeClient implements MistralAdapterClient {
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;
  private readonly originator: string;
  private readonly userAgent: string;

  constructor(options: MistralRuntimeClientOptions = {}) {
    this.fetchFn = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? MISTRAL_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.originator = options.originator ?? 'sentropic-llm-mesh';
    this.userAgent = options.userAgent ?? '@sentropic/llm-mesh';
  }

  private async post(
    request: GenerateRequest,
    context: ProviderRuntimeContext | undefined,
    accept: string,
    stream = false,
  ): Promise<Response> {
    const auth = getSecretAuthMaterial(context?.auth);
    if (!auth || !('accessToken' in auth) || !auth.accessToken) {
      throw Object.assign(new Error('Mistral account token is missing'), { status: 401 });
    }
    // [DOCUMENTED] Mistral chat/completions takes OpenAI function tools
    // natively ({ function: { name, description, parameters } }); project the
    // mesh tool shape onto it (same projection as the muse wire).
    const openAiTools = request.tools?.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.inputSchema,
        ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
      },
    }));
    const modelId = request.modelId ?? 'mistral-small-2603';
    const reasoningEffort = resolveMistralReasoningEffort(modelId, request.reasoning?.effort);
    const body: Record<string, unknown> = {
      model: modelId,
      messages: request.messages.map(toWireMessage),
      ...(stream ? { stream: true } : {}),
      ...(openAiTools?.length ? { tools: openAiTools } : {}),
      ...(request.toolChoice ? { tool_choice: openAiToolChoice(request.toolChoice) } : {}),
      ...(request.parallelToolCalls !== undefined
        ? { parallel_tool_calls: request.parallelToolCalls } : {}),
      ...(request.maxOutputTokens !== undefined ? { max_tokens: request.maxOutputTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.topP !== undefined ? { top_p: request.topP } : {}),
      // Proven slot: Vibe CLI sends reasoning_effort on this wire; clamp to
      // the catalog model's declared supportedEfforts when specified and omit
      // 'none'. Summary has no Chat expression (validated upstream).
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    };
    const response = await this.fetchFn(`${this.baseUrl}${MISTRAL_SERVING_PATH}`, {
      method: 'POST',
      signal: request.signal,
      headers: {
        authorization: `Bearer ${auth.accessToken}`,
        'content-type': 'application/json',
        accept,
        originator: this.originator,
        'user-agent': this.userAgent,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      // Key never enters the message: status + retry hint only.
      const retryAfter = Number(response.headers.get('retry-after'));
      throw Object.assign(new Error(`Mistral HTTP error (${response.status})`), {
        status: response.status,
        ...(Number.isFinite(retryAfter) && retryAfter > 0
          ? { retryAfterMs: retryAfter * 1_000 }
          : {}),
      });
    }
    return response;
  }

  async stream(request: StreamRequest, context?: ProviderRuntimeContext): Promise<StreamResult> {
    const carrier = responsesCarrierOf(request.providerOptions);
    const response = await this.post(request, context, 'text/event-stream', true);
    if (!response.body) {
      const done: StreamEvent = { type: 'done', data: { finishReason: 'unknown' } };
      return (async function* (): AsyncGenerator<StreamEvent> { yield done; })();
    }
    return (async function* (): AsyncGenerator<StreamEvent> {
      let sawText = false;
      let sawToolCalls = false;
      let rawFinish: string | undefined;
      let stashedUsage: TokenUsage | undefined;
      const sseState: { sawCleanEnd?: boolean } = {};
      const toolCallIds = new Map<number, string>();
      for await (const raw of parseSseJson(response.body!, sseState)) {
        const { text, reasoning } = extractContent(raw);
        const usage = extractUsage(raw);
        const finish = rawFinishOf(raw);
        if (finish) rawFinish = finish;
        if (reasoning) {
          yield { type: 'reasoning_delta', data: { delta: reasoning, kind: 'summary' } };
        }
        if (text) {
          sawText = true;
          yield { type: 'content_delta', data: { delta: text } };
        }
        for (const toolDelta of extractToolDeltas(raw)) {
          const known = toolCallIds.get(toolDelta.index);
          const toolCallId = known ?? toolDelta.id ?? `mistral-call-${toolDelta.index}`;
          if (!known) {
            toolCallIds.set(toolDelta.index, toolCallId);
            sawToolCalls = true;
            yield {
              type: 'tool_call_start',
              data: {
                toolCallId,
                providerCallId: toolDelta.id ?? toolCallId,
                name: requalifyResponseToolName(toolDelta.name ?? '', carrier),
                argumentsText: '',
              },
            };
            // A first fragment carrying only an id/name emits no empty
            // delta; argument text arrives as real fragments.
            if (!toolDelta.fragment) continue;
          } else if (!toolDelta.fragment && !toolDelta.name) {
            continue;
          }
          yield {
            type: 'tool_call_delta',
            data: {
              toolCallId,
              providerCallId: toolDelta.id ?? toolCallId,
              delta: toolDelta.fragment,
              ...(toolDelta.name ? { name: requalifyResponseToolName(toolDelta.name, carrier) } : {}),
            },
          };
        }
        if (usage) {
          // Only a usage chunk carrying a finish reason terminates (the
          // live shape). A finish-less usage chunk is accounting: stash the
          // latest and continue (spec §16.4, R4-MIN-3).
          if (!rawFinish) {
            stashedUsage = usage;
            continue;
          }
          yield {
            type: 'done',
            data: {
              finishReason: terminalFinish({ sawToolCalls, rawFinish, sawText }),
              ...(rawFinish ? { providerRawFinishReason: rawFinish } : {}),
              usage,
            },
          };
          return;
        }
      }
      yield {
        type: 'done',
        data: {
          finishReason: terminalFinish({ sawToolCalls, rawFinish, sawText, sawCleanEnd: sseState.sawCleanEnd }),
          ...(rawFinish ? { providerRawFinishReason: rawFinish } : {}),
          ...(stashedUsage ? { usage: stashedUsage } : {}),
        },
      };
    })();
  }

  async generate(request: GenerateRequest, context?: ProviderRuntimeContext): Promise<GenerateResponse> {
    const response = await this.post(request, context, 'application/json');
    const payload: unknown = await response.json();
    const { text } = extractContent(payload);
    const usage = extractUsage(payload);
    const rawId = payload && typeof payload === 'object'
      ? textOf((payload as Record<string, unknown>).id)
      : null;
    const id = rawId ?? 'mistral_response';
    const firstChoice = payload && typeof payload === 'object'
      && Array.isArray((payload as Record<string, unknown>).choices)
      ? ((payload as Record<string, unknown>).choices as Array<unknown>)[0]
      : undefined;
    const choiceMessage = firstChoice && typeof firstChoice === 'object'
      ? (firstChoice as Record<string, unknown>).message
      : undefined;
    const carrier = responsesCarrierOf(request.providerOptions);
    const toolCalls = extractToolCalls(choiceMessage).map((call) => ({
      ...call, name: requalifyResponseToolName(call.name, carrier),
    }));
    const rawFinish = firstChoice && typeof firstChoice === 'object'
      ? textOf((firstChoice as Record<string, unknown>).finish_reason)
      : null;
    return {
      id,
      providerId: 'mistral',
      modelId: request.modelId ?? 'mistral-small-2603',
      message: {
        role: 'assistant',
        content: text,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      },
      text,
      toolCalls,
      finishReason: terminalFinish({
        sawToolCalls: toolCalls.length > 0,
        rawFinish: rawFinish ?? undefined,
        sawText: Boolean(text),
        sawCleanEnd: true,
      }),
      ...(usage ? { usage } : {}),
      ...(rawFinish ? { providerRawFinishReason: rawFinish } : {}),
    };
  }
}
