import { randomUUID } from 'crypto';
import type { AccountTransportAcquisition } from '../account-transports.js';
import { CLOUD_CODE_USER_AGENT } from '../enrollment/cloud-code.js';
import type {
  ProviderAdapter,
  ProviderEvent,
  ProviderRequest,
} from '../service/facade.js';

export const CLOUD_CODE_STREAM_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse';
export { CLOUD_CODE_USER_AGENT };

/**
 * google.rpc status values that mean an auth/permission refusal. They win
 * over any quota evidence: a PERMISSION_DENIED body may legitimately mention
 * "quota project" (x-goog-user-project) without being a quota refusal.
 */
const AUTH_REFUSAL_STATUSES = new Set(['PERMISSION_DENIED', 'UNAUTHENTICATED']);

/**
 * google.rpc error `status` value that means quota/rate-limit exhaustion.
 * Google answers quota as HTTP 429 or as a 4xx carrying RESOURCE_EXHAUSTED.
 */
const QUOTA_EXHAUSTED_STATUS = 'RESOURCE_EXHAUSTED';

/**
 * Closed set of google.rpc ErrorInfo `reason` values that mean quota/rate-limit
 * exhaustion (exact strings only — never matched against free message prose).
 */
const QUOTA_ERROR_REASONS = new Set([
  'RATE_LIMIT_EXCEEDED',
  'RESOURCE_EXHAUSTED',
  'QUOTA_EXCEEDED',
  'USAGE_LIMIT_EXCEEDED',
  'TOO_MANY_REQUESTS',
]);

/** True when an error `details` array carries a quota ErrorInfo `reason`. */
const hasQuotaErrorReason = (details: unknown): boolean => {
  if (!Array.isArray(details)) return false;
  for (const entry of details) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const reason = (entry as Record<string, unknown>).reason;
    if (typeof reason === 'string' && QUOTA_ERROR_REASONS.has(reason)) return true;
  }
  return false;
};

/** Parse a JSON error body into its `error` record when present. */
const readErrorRecord = (bodyText: string): Record<string, unknown> | undefined => {
  if (!bodyText) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const nested = record.error;
  return nested && typeof nested === 'object' && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : record;
};

/**
 * Classify a refusal error record from structured evidence only: the
 * google.rpc `status`, an ErrorInfo `details[].reason` from the closed quota
 * set, or `code` 429. Free message prose is never quota evidence, and a
 * PERMISSION_DENIED / UNAUTHENTICATED status is always an auth refusal —
 * even when its message mentions quota.
 */
const classifyRefusalRecord = (
  record: Record<string, unknown>,
): 'quota' | 'auth' | undefined => {
  const status = typeof record.status === 'string' ? record.status : undefined;
  if (status !== undefined && AUTH_REFUSAL_STATUSES.has(status)) return 'auth';
  if (status === QUOTA_EXHAUSTED_STATUS) return 'quota';
  if (record.code === 429 || record.code === '429') return 'quota';
  if (hasQuotaErrorReason(record.details)) return 'quota';
  return undefined;
};

/**
 * Classify a refusal body. A non-JSON body is never quota evidence, so it
 * yields `undefined` and stays on the auth/failed path.
 */
const classifyRefusalBody = (bodyText: string): 'quota' | 'auth' | undefined => {
  const record = readErrorRecord(bodyText);
  return record ? classifyRefusalRecord(record) : undefined;
};

/** Retry-After header in seconds, converted to ms. */
const parseRetryAfterHeaderMs = (header: string | null): number | undefined => {
  if (!header) return undefined;
  const parsedSeconds = Number.parseInt(header, 10);
  return Number.isFinite(parsedSeconds) && parsedSeconds > 0 ? parsedSeconds * 1_000 : undefined;
};

/** google.rpc.RetryInfo `retryDelay` (e.g. "30s") from an error `details` array, in ms. */
const parseRetryDelayMs = (details: unknown): number | undefined => {
  if (!Array.isArray(details)) return undefined;
  for (const entry of details) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const type = typeof record['@type'] === 'string' ? record['@type'] : '';
    const delay = typeof record.retryDelay === 'string' ? record.retryDelay.trim() : '';
    if (!type.includes('RetryInfo') || !delay) continue;
    const match = /^(\d+(?:\.\d+)?)s$/.exec(delay);
    if (!match) continue;
    const seconds = Number.parseFloat(match[1]);
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1_000);
  }
  return undefined;
};

export interface CloudCodeEnvelope {
  project: string;
  requestId: string;
  model: string;
  userAgent: string;
  request: {
    contents: unknown[];
    generationConfig?: unknown;
    systemInstruction?: unknown;
    tools?: unknown[];
    toolConfig?: unknown;
  };
}

export function buildCloudCodeRequest(
  acquisition: AccountTransportAcquisition,
  request: ProviderRequest,
): { url: string; headers: Record<string, string>; body: CloudCodeEnvelope } {
  const project =
    (acquisition.runtime.metadata?.cloudaicompanionProject as string | undefined) ??
    (acquisition.material.metadata?.cloudaicompanionProject as string | undefined);

  if (!project || typeof project !== 'string' || project.trim().length === 0) {
    throw new Error(
      'Cloud Code transport error: cloudaicompanionProject is required in acquisition runtime metadata',
    );
  }

  // P1-2: Always generate a valid UUID v4 for envelope requestId
  const requestId = randomUUID();

  const headers: Record<string, string> = {
    Authorization: `Bearer ${acquisition.material.accessToken}`,
    'User-Agent': CLOUD_CODE_USER_AGENT,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...(acquisition.runtime.headers ?? {}),
  };

  const body: CloudCodeEnvelope = {
    project: project.trim(),
    requestId,
    model: request.modelId,
    userAgent: 'antigravity',
    request: {
      contents: request.contents,
      ...(request.generationConfig ? { generationConfig: request.generationConfig } : {}),
      ...(request.systemInstruction ? { systemInstruction: request.systemInstruction } : {}),
      ...(request.tools?.length ? { tools: request.tools } : {}),
      ...(request.toolConfig ? { toolConfig: request.toolConfig } : {}),
    },
  };

  return {
    url: CLOUD_CODE_STREAM_URL,
    headers,
    body,
  };
}

export async function* parseCloudCodeSSE(
  stream: ReadableStream<Uint8Array>,
): AsyncIterable<ProviderEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastUsage: unknown = null;
  let lastFinishReason: string | undefined;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;

        try {
          type CloudCodeStreamChunk = {
            candidates?: Array<{
              content?: { parts?: Array<{
                text?: string; thought?: boolean; thoughtSignature?: string;
                functionCall?: { id?: string; name?: string; args?: unknown };
              }> };
              finishReason?: string;
            }>;
            usageMetadata?: unknown;
            error?: {
              message?: string;
              code?: number;
              status?: string;
              details?: unknown;
            };
          };
          const parsed = JSON.parse(dataStr) as CloudCodeStreamChunk & {
            response?: CloudCodeStreamChunk;
          };
          const payload = parsed.response ?? parsed;

          if (payload.error) {
            const streamError = payload.error;
            // An in-stream quota refusal is a rate limit, never an auth
            // failure: it keeps the typed rate_limited code so the account
            // cools down instead of flipping to reauth. Structured evidence
            // only (code 429 / status RESOURCE_EXHAUSTED / a quota ErrorInfo
            // reason) — message prose is never quota evidence.
            const quota = streamError.code === 429
              || streamError.status === QUOTA_EXHAUSTED_STATUS
              || hasQuotaErrorReason(streamError.details);
            const retryAfterMs = parseRetryDelayMs(streamError.details);
            yield {
              kind: 'error',
              code: quota ? 'rate_limited' : String(streamError.code ?? 'sse_error'),
              message: streamError.message ?? 'Cloud Code SSE stream error',
              ...(quota
                ? { statusCode: 429, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
                : {}),
            };
            return;
          }

          const parts = payload.candidates?.[0]?.content?.parts;
          if (parts) {
            for (const part of parts) {
              if (part.text) yield {
                kind: part.thought ? 'reasoning' : 'content', delta: part.text,
              };
              if (part.functionCall?.name) yield {
                kind: 'tool-call',
                id: part.functionCall.id ?? part.functionCall.name,
                name: part.functionCall.name,
                arguments: part.functionCall.args ?? {},
                ...(part.thoughtSignature
                  ? { metadata: { thoughtSignature: part.thoughtSignature } }
                  : {}),
              };
            }
          }

          if (payload.usageMetadata) {
            lastUsage = payload.usageMetadata;
          }
          if (typeof payload.candidates?.[0]?.finishReason === 'string') {
            lastFinishReason = payload.candidates[0].finishReason;
          }
        } catch {
          // Ignore unparseable SSE data lines
        }
      }
    }

    // P1-1: Yield done event exactly once after stream completion
    yield {
      kind: 'done', usage: lastUsage ?? {},
      ...(lastFinishReason ? { finishReason: lastFinishReason } : {}),
    };
  } finally {
    reader.releaseLock();
  }
}

export class CloudCodeProviderAdapter implements ProviderAdapter {
  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  async *execute(
    acquisition: AccountTransportAcquisition,
    request: ProviderRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    if (signal.aborted) {
      // Q2B: abort = 0 outcome, handle via release
      return;
    }

    const { url, headers, body } = buildCloudCodeRequest(acquisition, request);

    for (const diagnostic of request.diagnostics ?? []) {
      yield { kind: 'diagnostic', ...diagnostic };
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        // Abort -> no outcome recorded
        return;
      }
      await acquisition.recordOutcome({
        status: 'failed',
        errorCode: 'network_error',
      });
      yield {
        kind: 'error',
        code: 'network_error',
        message: err instanceof Error ? err.message : String(err),
      };
      return;
    }

    if (signal.aborted) {
      return;
    }

    if (!response.ok) {
      // A provider quota refusal (HTTP 429, or another 4xx whose JSON body
      // carries structured quota evidence: status RESOURCE_EXHAUSTED, a quota
      // ErrorInfo reason, or code 429) must never be recorded as an auth
      // failure: only a genuine credential/permission rejection (401/403
      // without quota evidence, PERMISSION_DENIED, UNAUTHENTICATED) may flip
      // the account toward reauth. Message prose and non-JSON bodies are
      // never quota evidence.
      const bodyText = await response.text().catch(() => '');
      const errorRecord = readErrorRecord(bodyText);
      const retryAfterMs = parseRetryAfterHeaderMs(response.headers.get('Retry-After'))
        ?? (errorRecord ? parseRetryDelayMs(errorRecord.details) : undefined);
      const refusalClass = response.status >= 400 && response.status < 500
        ? classifyRefusalBody(bodyText)
        : undefined;
      if (response.status === 429 || refusalClass === 'quota') {
        await acquisition.recordOutcome({
          status: 'rate_limited',
          providerStatusCode: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
        yield {
          kind: 'error',
          code: 'rate_limited',
          message: `Cloud Code rate limit exceeded (${response.status})`,
          statusCode: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
        return;
      }
      if (response.status === 401 || response.status === 403) {
        await acquisition.recordOutcome({
          status: 'auth_failed',
          providerStatusCode: response.status,
        });
        yield {
          kind: 'error',
          code: 'auth_failed',
          message: `Cloud Code authentication failed (${response.status})`,
          statusCode: response.status,
        };
        return;
      }
      await acquisition.recordOutcome({
        status: 'failed',
        providerStatusCode: response.status,
      });
      yield {
        kind: 'error',
        code: 'http_error',
        message: `Cloud Code HTTP error (${response.status})`,
        statusCode: response.status,
      };
      return;
    }

    if (!response.body) {
      await acquisition.recordOutcome({ status: 'failed', errorCode: 'no_body' });
      yield { kind: 'error', code: 'no_body', message: 'No response body received' };
      return;
    }

    let hasError = false;
    let quotaError = false;
    let quotaRetryAfterMs: number | undefined;
    // P0-6: Wrap SSE iteration in try-catch to guarantee recordOutcome on network/stream exception
    try {
      for await (const event of parseCloudCodeSSE(response.body)) {
        if (signal.aborted) {
          return;
        }
        if (event.kind === 'error') {
          hasError = true;
          if (event.code === 'rate_limited') {
            quotaError = true;
            quotaRetryAfterMs ??= event.retryAfterMs;
          }
        }
        yield event;
      }
    } catch (streamErr) {
      if (signal.aborted) {
        return;
      }
      await acquisition.recordOutcome({
        status: 'failed',
        errorCode: 'stream_error',
      });
      yield {
        kind: 'error',
        code: 'stream_error',
        message: streamErr instanceof Error ? streamErr.message : String(streamErr),
      };
      return;
    }

    if (!signal.aborted) {
      await acquisition.recordOutcome({
        status: quotaError ? 'rate_limited' : hasError ? 'failed' : 'success',
        ...(quotaError
          ? {
            providerStatusCode: 429,
            ...(quotaRetryAfterMs !== undefined ? { retryAfterMs: quotaRetryAfterMs } : {}),
          }
          : {}),
      });
    }
  }
}
