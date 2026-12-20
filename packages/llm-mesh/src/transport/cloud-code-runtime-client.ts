import type { AccountTransportAcquisition } from '../account-transports.js';
import type { AccountTransportAuthMaterial } from '../auth.js';
import { getSecretAuthMaterial } from '../auth.js';
import type { GeminiAdapterClient } from '../adapters.js';
import type { GenerateRequest, GenerateResponse, StreamRequest, StreamResult } from '../generation.js';
import {
  fetchAvailableModels,
  type CloudCodeModelCatalogue,
} from '../enrollment/cloud-code.js';
import type { LlmMeshMessage } from '../messages.js';
import type { ProviderRuntimeContext } from '../registry.js';
import type { ProviderEvent, ProviderRequest } from '../service/facade.js';
import type { StreamEvent, TokenUsage } from '../streaming.js';
import type { ToolCall } from '../tools.js';
import { CloudCodeProviderAdapter } from './cloud-code-transport.js';

const DEFAULT_CLOUD_CODE_MODEL_ID = 'gemini-3.7-flash';

const asSchema = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

export interface CloudCodeSchemaProjection {
  readonly schema: Record<string, unknown>;
  readonly droppedConstraints: readonly string[];
}

/**
 * Project JSON Schema onto the Cloud Code subset and return every lossy step.
 * The provider request carries only `schema`; diagnostics travel on the local
 * canonical stream so weakening is observable without sending unknown fields
 * to Google.
 */
export const projectCloudCodeSchema = (
  value: unknown,
  path = '$',
): CloudCodeSchemaProjection => {
  const input = asSchema(value);
  if (!input) return { schema: {}, droppedConstraints: [`${path}:non-object-schema`] };
  const output: Record<string, unknown> = {};
  const dropped: string[] = [];
  const handled = new Set([
    'type', 'format', 'title', 'description', 'nullable', 'minItems', 'maxItems',
    'minimum', 'maximum', 'enum', 'const', 'items', 'properties', 'required',
    'anyOf', 'oneOf', 'default', 'examples',
  ]);
  const declaredTypes = Array.isArray(input.type) ? input.type : undefined;
  const type = declaredTypes?.find((entry) => entry !== 'null') ?? input.type;
  if (typeof type === 'string') output.type = type;
  if (declaredTypes?.includes('null')) output.nullable = true;
  for (const key of ['format', 'title', 'description'] as const) {
    if (typeof input[key] === 'string') output[key] = input[key];
  }
  for (const key of ['nullable', 'minItems', 'maxItems', 'minimum', 'maximum'] as const) {
    if (typeof input[key] === 'boolean' || typeof input[key] === 'number') {
      output[key] = input[key];
    }
  }
  if (Array.isArray(input.enum) && input.enum.every((entry) => typeof entry === 'string')) {
    output.enum = input.enum;
  } else if (typeof input.const === 'string') {
    output.enum = [input.const];
  }
  if (input.items !== undefined) {
    const projected = projectCloudCodeSchema(input.items, `${path}.items`);
    output.items = projected.schema;
    dropped.push(...projected.droppedConstraints);
  }
  const properties = asSchema(input.properties);
  if (properties) {
    output.properties = Object.fromEntries(Object.entries(properties).map(([key, schema]) => {
      const projected = projectCloudCodeSchema(schema, `${path}.properties.${key}`);
      dropped.push(...projected.droppedConstraints);
      return [key, projected.schema];
    }));
  }
  if (Array.isArray(input.required)) {
    output.required = input.required.filter((entry) => typeof entry === 'string');
  }
  const alternatives = Array.isArray(input.anyOf)
    ? input.anyOf
    : Array.isArray(input.oneOf) ? input.oneOf : undefined;
  if (alternatives) {
    output.anyOf = alternatives.map((alternative, index) => {
      const projected = projectCloudCodeSchema(alternative, `${path}.anyOf[${index}]`);
      dropped.push(...projected.droppedConstraints);
      return projected.schema;
    });
    if (Array.isArray(input.oneOf)) dropped.push(`${path}:oneOf->anyOf`);
  }
  if (Array.isArray(input.enum) && !input.enum.every((entry) => typeof entry === 'string')) {
    dropped.push(`${path}:non-string-enum`);
  }
  if (input.const !== undefined && typeof input.const !== 'string') {
    dropped.push(`${path}:non-string-const`);
  }
  for (const key of Object.keys(input)) {
    if (!handled.has(key)) dropped.push(`${path}:${key}`);
  }
  return { schema: output, droppedConstraints: [...new Set(dropped)].sort() };
};

const messageParts = (message: LlmMeshMessage): unknown[] => {
  if (typeof message.content === 'string') return [{ text: message.content }];
  return message.content.map((part) => {
    if (part.type === 'text') return { text: part.text };
    if (part.type === 'reasoning') return {
      text: part.text,
      thought: true,
      ...(part.signature ? { thoughtSignature: part.signature } : {}),
    };
    if (part.type === 'image') return part.data
      ? { inlineData: { mimeType: part.mediaType ?? 'application/octet-stream', data: part.data } }
      : { fileData: { mimeType: part.mediaType, fileUri: part.url } };
    return part.data
      ? { inlineData: { mimeType: part.mediaType ?? 'application/octet-stream', data: part.data } }
      : { fileData: { mimeType: part.mediaType, fileUri: part.url } };
  });
};

const cloudCodeToolConfig = (request: GenerateRequest): unknown => {
  if (!request.toolChoice) return undefined;
  const choice = request.toolChoice;
  const mode = choice === 'required' || (typeof choice === 'object' && choice.type === 'tool')
    ? 'ANY'
    : choice === 'none' ? 'NONE' : 'AUTO';
  return {
    functionCallingConfig: {
      mode,
      ...(typeof choice === 'object' && choice.type === 'tool'
        ? { allowedFunctionNames: [choice.name] }
        : {}),
    },
  };
};

// Cloud Code `fetchAvailableModels` (2026-12-19) announces Gemini 4 Helium
// without the `4-` generation segment (`gemini-helium-{low,medium,high,xhigh}`),
// while the canonical catalog / direct Gemini API id is `gemini-4-helium`.
const CLOUD_CODE_WIRE_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'gemini-4-helium': 'gemini-helium',
};

const cloudCodeWireBaseModelId = (modelId: string): string =>
  CLOUD_CODE_WIRE_MODEL_ALIASES[modelId] ?? modelId;

// Cloud Code models with an announced xhigh wire id (agy models,
// 2026-11-22: gemini-4-neon-xhigh and gemini-4-hydrogen-xhigh; Argon and
// Carbon have no xhigh; 2026-12-19: gemini-helium-xhigh). Both xhigh and max
// map to XHIGH for these models; every other model keeps clamping to HIGH.
const CLOUD_CODE_XHIGH_MODEL_IDS: ReadonlySet<string> = new Set([
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-helium',
]);

const cloudCodeThinkingLevel = (request: GenerateRequest): 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH' | undefined => {
  const effort = request.reasoning?.effort;
  if (!effort || effort === 'none') return undefined;
  if (effort === 'low') return 'LOW';
  if (effort === 'medium') return 'MEDIUM';
  if (effort === 'xhigh' || effort === 'max') {
    const modelId = request.modelId ?? (typeof request.model === 'string' ? request.model : undefined);
    if (modelId && CLOUD_CODE_XHIGH_MODEL_IDS.has(cloudCodeWireBaseModelId(modelId))) return 'XHIGH';
    return 'HIGH';
  }
  return 'HIGH';
};

const cloudCodeThinkingConfig = (request: GenerateRequest): unknown => {
  if (!request.reasoning) return undefined;
  const config = {
    ...(cloudCodeThinkingLevel(request)
      ? { thinkingLevel: cloudCodeThinkingLevel(request) }
      : {}),
    ...(request.reasoning.enabled !== undefined
      ? { includeThoughts: request.reasoning.enabled }
      : {}),
    ...(request.reasoning.budgetTokens !== undefined
      ? { thinkingBudget: request.reasoning.budgetTokens }
      : {}),
  };
  return Object.keys(config).length > 0 ? config : undefined;
};

const functionResponse = (output: unknown): Record<string, unknown> =>
  asSchema(output) ?? { output: output ?? null };

const contents = (messages: readonly LlmMeshMessage[]) => messages.flatMap((message) => {
  if (message.role === 'system' || message.role === 'developer') return [];
  if (message.role === 'tool') return [{
    role: 'user', parts: [{ functionResponse: {
      id: message.toolResult.providerCallId ?? message.toolResult.toolCallId,
      name: message.toolResult.name, response: functionResponse(message.toolResult.output),
    } }],
  }];
  const parts = messageParts(message);
  if (message.role === 'assistant') message.toolCalls?.forEach((call) => parts.push({
    ...(typeof call.metadata?.thoughtSignature === 'string'
      ? { thoughtSignature: call.metadata.thoughtSignature }
      : {}),
    functionCall: {
      id: call.providerCallId ?? call.toolCallId, name: call.name,
      args: call.arguments ?? (() => {
        try { return JSON.parse(call.argumentsText); } catch { return call.argumentsText; }
      })(),
    },
  }));
  return [{ role: message.role === 'assistant' ? 'model' : 'user', parts }];
});

const requestedModelId = (request: GenerateRequest): string => request.modelId
  ?? (typeof request.model === 'string' ? request.model : DEFAULT_CLOUD_CODE_MODEL_ID);

const resolveWireModelId = (
  request: GenerateRequest,
  catalogue: CloudCodeModelCatalogue,
): string => {
  const modelId = requestedModelId(request);
  const wireBaseModelId = cloudCodeWireBaseModelId(modelId);
  const available = new Set(catalogue.models);
  const thinkingLevel = cloudCodeThinkingLevel(request);
  if (thinkingLevel) {
    const suffixedModelId = `${wireBaseModelId}-${thinkingLevel.toLowerCase()}`;
    if (available.has(suffixedModelId)) return suffixedModelId;
    if (thinkingLevel === 'XHIGH') {
      const highModelId = `${wireBaseModelId}-high`;
      if (available.has(highModelId)) return highModelId;
    }
  }
  if (available.has(wireBaseModelId)) return wireBaseModelId;
  const tieredModelId = `${wireBaseModelId}-tiered`;
  if (available.has(tieredModelId)) return tieredModelId;
  const effort = thinkingLevel?.toLowerCase() ?? 'default';
  // Typed like an upstream 404 so routing reports an unknown model instead of
  // a generic account-unavailable 503.
  throw Object.assign(new Error(
    `Cloud Code model ${modelId} with effort ${effort} is not available in this account's catalogue`,
  ), { statusCode: 404, code: 'model_not_found' });
};

const providerRequest = (request: GenerateRequest, wireModelId: string): ProviderRequest => {
  const projections = request.tools?.map((tool) => ({
    tool,
    projection: projectCloudCodeSchema(tool.inputSchema, `tools.${tool.name}`),
  })) ?? [];
  const responseProjection = request.responseFormat?.type === 'json-schema'
    ? projectCloudCodeSchema(request.responseFormat.schema, 'responseFormat.schema')
    : undefined;
  const droppedConstraints = [
    ...projections.flatMap(({ projection }) => projection.droppedConstraints),
    ...(responseProjection?.droppedConstraints ?? []),
  ];
  return {
    modelId: wireModelId,
    contents: contents(request.messages),
    systemInstruction: {
      parts: request.messages
        .filter((message) => message.role === 'system' || message.role === 'developer')
        .flatMap(messageParts),
    },
    ...(projections.length ? { tools: [{ functionDeclarations: projections.map(({ tool, projection }) => ({
      name: tool.name, description: tool.description, parameters: projection.schema,
    })) }] } : {}),
    ...(droppedConstraints.length > 0 ? { diagnostics: [{
      code: 'cloud-code-schema-projection-loss',
      message: `Cloud Code schema projection omitted ${droppedConstraints.length} constraint(s)`,
      metadata: { droppedConstraints },
    }] } : {}),
    ...(cloudCodeToolConfig(request) ? { toolConfig: cloudCodeToolConfig(request) } : {}),
    generationConfig: {
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.topP !== undefined ? { topP: request.topP } : {}),
      ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
      ...(request.responseFormat?.type === 'json-object' || responseProjection
        ? { responseMimeType: 'application/json' }
        : {}),
      ...(responseProjection ? { responseSchema: responseProjection.schema } : {}),
      ...(cloudCodeThinkingConfig(request)
        ? { thinkingConfig: cloudCodeThinkingConfig(request) }
        : {}),
    },
  };
};

const usage = (value: unknown): TokenUsage => {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const inputTokens = Number(record.promptTokenCount ?? record.promptTokens ?? 0);
  const outputTokens = Number(record.candidatesTokenCount ?? record.outputTokens ?? 0);
  const thoughtsTokenCount = Number(record.thoughtsTokenCount);
  return {
    inputTokens, outputTokens,
    ...(Number.isFinite(thoughtsTokenCount) ? { thoughtsTokenCount } : {}),
    totalTokens: Number(record.totalTokenCount ?? inputTokens + outputTokens),
    providerRawUsage: value,
  };
};

export class CloudCodeRuntimeClient implements GeminiAdapterClient {
  private readonly adapter: CloudCodeProviderAdapter;
  // Intentionally no TTL/size cap: account/session-lease entries evict failed fetches only;
  // a server-removed model id can therefore remain theoretically stale for the client's lifetime.
  private readonly catalogueCache = new Map<string, Promise<CloudCodeModelCatalogue>>();

  constructor(private readonly fetchFn: typeof fetch = fetch) {
    this.adapter = new CloudCodeProviderAdapter(fetchFn);
  }

  private async getCatalogue(
    acquisition: AccountTransportAcquisition,
  ): Promise<CloudCodeModelCatalogue> {
    const project = acquisition.runtime.metadata?.cloudaicompanionProject;
    if (typeof project !== 'string' || project.trim().length === 0) {
      throw new Error('Cloud Code model catalogue requires cloudaicompanionProject');
    }
    const cacheKey = [
      acquisition.lease.accountId,
      acquisition.lease.stableSessionId,
      project.trim(),
    ].join('\u001f');
    const cached = this.catalogueCache.get(cacheKey);
    if (cached) return cached;

    const pending = fetchAvailableModels({
      accessToken: acquisition.material.accessToken,
      cloudaicompanionProject: project,
      fetchFn: this.fetchFn,
    });
    this.catalogueCache.set(cacheKey, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.catalogueCache.get(cacheKey) === pending) this.catalogueCache.delete(cacheKey);
      throw error;
    }
  }

  async stream(request: StreamRequest, context?: ProviderRuntimeContext): Promise<StreamResult> {
    const auth = getSecretAuthMaterial(context?.auth);
    if (!auth || auth.type !== 'account-transport' || !auth.accessToken) {
      throw Object.assign(new Error('Cloud Code account token is missing'), { status: 401 });
    }
    const material = auth as AccountTransportAuthMaterial;
    const metadata = material.metadata;
    const acquisition: AccountTransportAcquisition = {
      material,
      descriptor: { sourceType: 'account-transport', accountProviderId: material.provider },
      lease: {
        leaseId: String(metadata?.leaseId ?? 'route'), accountId: material.accountId ?? 'route',
        stableSessionId: String(metadata?.stableSessionId ?? 'route'),
        createdAt: new Date().toISOString(),
      },
      reservation: {
        reservationId: 'route', accountId: material.accountId ?? 'route', leaseId: 'route',
        expiresAt: new Date().toISOString(),
      },
      runtime: { stableSessionId: String(metadata?.stableSessionId ?? 'route'), metadata },
      async recordOutcome() {},
    };
    const catalogue = await this.getCatalogue(acquisition);
    const wireModelId = resolveWireModelId(request, catalogue);
    return this.events(this.adapter.execute(
      acquisition, providerRequest(request, wireModelId),
      request.signal ?? new AbortController().signal,
    ));
  }

  private async *events(source: AsyncIterable<ProviderEvent>): AsyncGenerator<StreamEvent> {
    let sawToolCall = false;
    for await (const event of source) {
      if (event.kind === 'content') yield { type: 'content_delta', data: { delta: event.delta } };
      else if (event.kind === 'reasoning') yield {
        type: 'reasoning_delta', data: { delta: event.delta, kind: 'summary' },
      };
      else if (event.kind === 'tool-call') {
        sawToolCall = true;
        yield { type: 'tool_call_start', data: {
          toolCallId: event.id, providerCallId: event.id, name: event.name,
          argumentsText: JSON.stringify(event.arguments), arguments: event.arguments,
          ...(event.metadata ? { metadata: event.metadata } : {}),
        } };
      }
      else if (event.kind === 'diagnostic') yield {
        type: 'status', data: {
          status: 'schema_projection', providerId: 'gemini',
          message: event.message,
          metadata: { code: event.code, ...(event.metadata ?? {}) },
        },
      };
      else if (event.kind === 'error') yield { type: 'error', data: {
        providerId: 'gemini', message: event.message, code: event.code,
        // A typed quota refusal (rate_limited) is retryable even when the HTTP
        // status was a 403 carrying RESOURCE_EXHAUSTED.
        retryable: event.code === 'rate_limited'
          || event.statusCode === 429
          || Boolean(event.statusCode && event.statusCode >= 500),
        ...(event.statusCode ? { statusCode: event.statusCode } : {}),
        ...(event.retryAfterMs ? { retryAfterMs: event.retryAfterMs } : {}),
      } };
      else yield { type: 'done', data: {
        finishReason: sawToolCall || event.finishReason === 'FUNCTION_CALL'
          ? 'tool_calls'
          : event.finishReason === 'MAX_TOKENS' ? 'length' : 'stop',
        ...(event.finishReason ? { providerRawFinishReason: event.finishReason } : {}),
        usage: usage(event.usage),
      } };
    }
  }

  async generate(request: GenerateRequest, context?: ProviderRuntimeContext): Promise<GenerateResponse> {
    let text = ''; let finalUsage: TokenUsage | undefined; const calls: ToolCall[] = [];
    let finishReason: GenerateResponse['finishReason'] = 'stop';
    let providerRawFinishReason: string | undefined;
    for await (const event of await this.stream(request, context)) {
      if (event.type === 'content_delta') text += event.data.delta;
      else if (event.type === 'tool_call_start') {
        calls.push(event.data); finishReason = 'tool_calls';
      }
      else if (event.type === 'error') throw Object.assign(new Error(event.data.message), event.data);
      else if (event.type === 'done') {
        finalUsage = event.data.usage;
        finishReason = event.data.finishReason ?? finishReason;
        providerRawFinishReason = event.data.providerRawFinishReason;
      }
    }
    return {
      id: 'cloud_code_response', providerId: 'gemini',
      modelId: request.modelId ?? DEFAULT_CLOUD_CODE_MODEL_ID,
      message: { role: 'assistant', content: text, ...(calls.length ? { toolCalls: calls } : {}) },
      text, toolCalls: calls, finishReason,
      ...(providerRawFinishReason ? { providerRawFinishReason } : {}),
      ...(finalUsage ? { usage: finalUsage } : {}),
    };
  }
}
