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
 * google.rpc error `status` value that means quota/rate-limit exhaustion.
 * Google answers quota as HTTP 429 or as a 4xx carrying RESOURCE_EXHAUSTED.
 */
const QUOTA_EXHAUSTED_STATUS = 'RESOURCE_EXHAUSTED';

/**
 * google.rpc error `status` values that mean an auth/permission refusal.
 * `UNAUTHENTICATED` wins over any quota evidence (an expired credential
 * stays an auth failure even if the body carries stray quota metadata).
 * `PERMISSION_DENIED` is only the fallback: OnePlatform maps HTTP 403 to
 * it, so a quota `ErrorInfo` reason on a 403 PERMISSION_DENIED body is
 * quota evidence and must win (see classifyRefusalRecord).
 */
const UNAUTHENTICATED_STATUS = 'UNAUTHENTICATED';
const PERMISSION_DENIED_STATUS = 'PERMISSION_DENIED';

/**
 * Closed set of google.rpc ErrorInfo `reason` values that mean quota/rate-limit
 * exhaustion (exact strings only — never matched against free message prose).
 * Mirrors `QUOTA_USAGE_LIMIT_REASONS` in UPPER_SNAKE_CASE so a proto3-only
 * ErrorInfo refusal classifies exactly like the legacy camelCase
 * `usageLimits` body it replaces.
 */
const QUOTA_ERROR_REASONS = new Set([
  'RATE_LIMIT_EXCEEDED',
  'USER_RATE_LIMIT_EXCEEDED',
  'RESOURCE_EXHAUSTED',
  'QUOTA_EXCEEDED',
  'DAILY_LIMIT_EXCEEDED',
  'SERVING_LIMIT_EXCEEDED',
  'USAGE_LIMIT_EXCEEDED',
  'TOO_MANY_REQUESTS',
]);

/**
 * Closed set of camelCase `reason` values Google JSON REST APIs put in
 * `error.errors[]` entries with `domain: "usageLimits"` on quota refusals.
 */
const QUOTA_USAGE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
  'servingLimitExceeded',
]);

const isTypedDetail = (
  entry: Record<string, unknown>,
  typeSuffix: string,
): boolean => {
  const type = typeof entry['@type'] === 'string' ? entry['@type'] : '';
  return type === `type.googleapis.com/google.rpc.${typeSuffix}`
    || type.endsWith(`/google.rpc.${typeSuffix}`);
};

/** True when an error `details` array carries a quota ErrorInfo `reason`. */
const hasQuotaErrorReason = (details: unknown): boolean => {
  if (!Array.isArray(details)) return false;
  for (const entry of details) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (!isTypedDetail(record, 'ErrorInfo')) continue;
    const reason = record.reason;
    if (typeof reason === 'string' && QUOTA_ERROR_REASONS.has(reason)) return true;
  }
  return false;
};

/** True when a Google JSON REST `error.errors[]` carries a usageLimits quota reason. */
const hasUsageLimitsQuotaReason = (errors: unknown): boolean => {
  if (!Array.isArray(errors)) return false;
  for (const entry of errors) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.domain !== 'usageLimits') continue;
    const reason = record.reason;
    if (typeof reason === 'string' && QUOTA_USAGE_LIMIT_REASONS.has(reason)) return true;
  }
  return false;
};

/** Parse a JSON error payload (object, single-element array, or SSE frame). */
const parseErrorJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Recognized google.rpc / OnePlatform error fields. A payload without any
 * of them (a leading `{"metadata":{}}` frame, a candidates chunk) is not an
 * error record and must never short-circuit the scan for the real refusal.
 */
const hasErrorFields = (record: Record<string, unknown>): boolean =>
  'status' in record || 'details' in record || 'errors' in record || 'code' in record;

/**
 * Extract the error record from one parsed payload when it actually carries
 * one: either a valid nested `error` object or recognized top-level error
 * fields. Nested arrays are rejected, never unwrapped twice.
 */
const asErrorRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const nested = record.error;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const nestedRecord = nested as Record<string, unknown>;
    return hasErrorFields(nestedRecord) || typeof nestedRecord.message === 'string'
      ? nestedRecord
      : undefined;
  }
  return hasErrorFields(record) ? record : undefined;
};

/**
 * Unwrap a parsed JSON payload into its `error` record when present: a
 * OnePlatform streaming endpoint can wrap the HTTP JSON error in an array,
 * scanned item by item for the first entry that carries an error, and the
 * record itself may nest the error under `error`.
 */
const unwrapErrorRecord = (parsed: unknown): Record<string, unknown> | undefined => {
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const record = asErrorRecord(item);
      if (record) return record;
    }
    return undefined;
  }
  return asErrorRecord(parsed);
};

/**
 * Parse a refusal body into its `error` record when present. An SSE-framed
 * refusal (`:streamGenerateContent?alt=sse`) can carry several event blocks —
 * a JSON error frame followed by a terminating `data: [DONE]` sentinel: each
 * blank-line-separated block parses on its own and the first block that
 * yields an error record wins, so the sentinel never poisons the error frame.
 */
const readErrorRecord = (bodyText: string): Record<string, unknown> | undefined => {
  if (!bodyText) return undefined;
  const direct = unwrapErrorRecord(parseErrorJson(bodyText));
  if (direct) return direct;
  for (const block of bodyText.split(/\r?\n\r?\n/)) {
    const payload = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((data) => data.length > 0 && data !== '[DONE]')
      .join('\n');
    if (!payload) continue;
    const record = unwrapErrorRecord(parseErrorJson(payload));
    if (record) return record;
  }
  return undefined;
};

/**
 * Classify a refusal error record from structured evidence only. `UNAUTHENTICATED`
 * is always an auth refusal. Otherwise quota evidence wins — the google.rpc
 * `status` `RESOURCE_EXHAUSTED`, `code` 429, an ErrorInfo `details[].reason`
 * from the closed quota set, or a `usageLimits` `errors[].reason` — so a real
 * OnePlatform 403 `PERMISSION_DENIED` carrying `RATE_LIMIT_EXCEEDED` classifies
 * as quota. Only without quota evidence does `PERMISSION_DENIED` stay an auth
 * refusal: a missing quota project (x-goog-user-project) 403 mentions "quota"
 * in prose and carries `USER_PROJECT_DENIED` / `CONSUMER_INVALID` /
 * `SERVICE_DISABLED` / `IAM_PERMISSION_DENIED`, never a quota reason. Free
 * message prose is never quota evidence.
 */
const classifyRefusalRecord = (
  record: Record<string, unknown>,
): 'quota' | 'auth' | undefined => {
  const status = typeof record.status === 'string' ? record.status : undefined;
  if (status === UNAUTHENTICATED_STATUS) return 'auth';
  if (status === QUOTA_EXHAUSTED_STATUS) return 'quota';
  if (record.code === 429 || record.code === '429') return 'quota';
  if (hasQuotaErrorReason(record.details)) return 'quota';
  if (hasUsageLimitsQuotaReason(record.errors)) return 'quota';
  if (status === PERMISSION_DENIED_STATUS) return 'auth';
  return undefined;
};

/**
 * Classify a refusal body through its parsed error record. A non-JSON body
 * never yields a record, so it stays on the auth/failed path.
 */
const classifyRefusalRecordFromBody = (
  record: Record<string, unknown> | undefined,
): 'quota' | 'auth' | undefined => (record ? classifyRefusalRecord(record) : undefined);

/**
 * Hard ceiling for a provider-asked retry delay. A model-specific daily
 * quota reset (RetryInfo "86400s") or a runaway header must not lock the
 * whole account for hours: the cooldown falls back to this bound.
 */
const MAX_RETRY_AFTER_MS = 15 * 60 * 1_000;

/**
 * Validate and clamp a retry delay in ms. Rejects NaN/Infinity, non-positive
 * and non-finite values (which would otherwise poison `new Date(now + ms)`
 * into an Invalid Date and wedge the account in cooldown); clamps anything
 * above MAX_RETRY_AFTER_MS.
 */
const clampRetryMs = (ms: number): number | undefined =>
  Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), MAX_RETRY_AFTER_MS) : undefined;

/**
 * Retry-After header, in ms. RFC 9110 `delay-seconds` (`1*DIGIT`) only —
 * "500ms", "-5" or "2026-…T…Z" are never prefix-parsed as seconds — plus
 * the HTTP-date forms, measured against `nowMs`.
 */
// RFC 9110 HTTP-date wire forms: IMF-fixdate (preferred) and the obsolete
// RFC 850-date / asctime-date forms receivers still accept, plus the strict
// ISO-8601 timestamps some Google front-ends send. Only these exact shapes
// reach `Date.parse`: V8's legacy parser accepts malformed non-dates
// ("1.2.30", "retry 1/1/2028", lowercase variants) as real dates.
const HTTP_DATE_PATTERN = new RegExp(
  '^(?:'
  // IMF-fixdate: Tue, 08 Dec 2026 12:05:00 GMT
  + '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \\d{2}'
  + ' (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \\d{4}'
  + ' \\d{2}:\\d{2}:\\d{2} GMT'
  + '|'
  // RFC 850-date: Tuesday, 08-Dec-26 12:05:00 GMT
  + '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \\d{2}'
  + '-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\\d{2}'
  + ' \\d{2}:\\d{2}:\\d{2} GMT'
  + '|'
  // asctime-date: Tue Dec  8 12:05:00 2026
  + '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)'
  + ' (?: |\\d)\\d \\d{2}:\\d{2}:\\d{2} \\d{4}'
  + ')$',
);
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const MONTH_BY_NAME: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const HTTP_MONTH = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const IMF_FIXDATE_PATTERN = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) ${HTTP_MONTH} (\\d{4}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$`,
);
const RFC850_DATE_PATTERN = new RegExp(
  `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-${HTTP_MONTH}-(\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$`,
);
const ASCTIME_DATE_PATTERN = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ${HTTP_MONTH} ( ?\\d|\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) (\\d{4})$`,
);

/**
 * Parse an RFC 9110 HTTP-date by its fields in UTC — never `Date.parse`:
 * the asctime form carries no timezone token and V8 reads it in host local
 * time (a 5s delay becomes 5h05 ahead of UTC-negative hosts, clamped to
 * the 15-minute ceiling), and a lenient parser may roll calendar-invalid
 * fields over instead of rejecting them. The round-trip component check
 * rejects overflow (Feb 31, hour 25) that `Date.UTC` would roll forward.
 * Two-digit rfc850 years use the RFC pivot: 00-49 in the 2000s, 50-99 in
 * the 1900s.
 */
const parseHttpDateMs = (trimmed: string): number | undefined => {
  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  let second: number;
  const imf = IMF_FIXDATE_PATTERN.exec(trimmed);
  const rfc850 = imf ? null : RFC850_DATE_PATTERN.exec(trimmed);
  const asctime = imf || rfc850 ? null : ASCTIME_DATE_PATTERN.exec(trimmed);
  if (imf) {
    month = MONTH_BY_NAME[imf[2]] ?? -1;
    day = Number(imf[1]);
    year = Number(imf[3]);
    hour = Number(imf[4]);
    minute = Number(imf[5]);
    second = Number(imf[6]);
  } else if (rfc850) {
    const twoDigitYear = Number(rfc850[3]);
    year = twoDigitYear <= 49 ? 2000 + twoDigitYear : 1900 + twoDigitYear;
    month = MONTH_BY_NAME[rfc850[2]] ?? -1;
    day = Number(rfc850[1]);
    hour = Number(rfc850[4]);
    minute = Number(rfc850[5]);
    second = Number(rfc850[6]);
  } else if (asctime) {
    month = MONTH_BY_NAME[asctime[1]] ?? -1;
    day = Number(asctime[2]);
    hour = Number(asctime[3]);
    minute = Number(asctime[4]);
    second = Number(asctime[5]);
    year = Number(asctime[6]);
  } else {
    return undefined;
  }
  const ms = Date.UTC(year, month, day, hour, minute, second);
  const parsed = new Date(ms);
  const valid = month >= 0
    && parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month
    && parsed.getUTCDate() === day
    && parsed.getUTCHours() === hour
    && parsed.getUTCMinutes() === minute
    && parsed.getUTCSeconds() === second;
  return valid ? ms : undefined;
};

const parseRetryAfterHeaderMs = (
  header: string | null,
  nowMs: number = Date.now(),
): number | undefined => {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    // Clamp before multiplying: a seconds value at or above the ceiling —
    // including any digit string that overflows IEEE-754 to Infinity —
    // clamps to the ceiling instead of overflowing `* 1_000` to Infinity,
    // which clampRetryMs would reject back to the 60s default.
    if (seconds >= MAX_RETRY_AFTER_MS / 1_000) return MAX_RETRY_AFTER_MS;
    return clampRetryMs(seconds * 1_000);
  }
  if (!HTTP_DATE_PATTERN.test(trimmed) && !ISO_DATE_PATTERN.test(trimmed)) {
    return undefined;
  }
  // HTTP-date forms parse by UTC fields (see parseHttpDateMs); only the
  // strict ISO shape reaches Date.parse, where the timezone is explicit.
  const dateMs = HTTP_DATE_PATTERN.test(trimmed)
    ? parseHttpDateMs(trimmed)
    : Date.parse(trimmed);
  return dateMs !== undefined && Number.isFinite(dateMs) ? clampRetryMs(dateMs - nowMs) : undefined;
};

/**
 * google.rpc.RetryInfo `retryDelay` (protobuf Duration, e.g. "30s" or
 * "12.5s") from an error `details` array, in ms. Sub-second delays round
 * up (a 250ms delay is never floored to a 0ms retry), and the value is
 * clamped by clampRetryMs.
 */
const parseRetryDelayMs = (details: unknown): number | undefined => {
  if (!Array.isArray(details)) return undefined;
  for (const entry of details) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (!isTypedDetail(record, 'RetryInfo')) continue;
    const delay = typeof record.retryDelay === 'string' ? record.retryDelay.trim() : '';
    if (!delay) continue;
    const match = /^(\d+(?:\.\d+)?)s$/.exec(delay);
    if (!match) continue;
    const seconds = Number.parseFloat(match[1]);
    // Clamp before multiplying, like parseRetryAfterHeaderMs: a seconds
    // value at or above the ceiling (or one that overflows IEEE-754)
    // clamps instead of turning into Infinity, which clampRetryMs would
    // reject back to the default cooldown.
    const ms = seconds >= MAX_RETRY_AFTER_MS / 1_000
      ? MAX_RETRY_AFTER_MS
      : clampRetryMs(seconds * 1_000);
    if (ms !== undefined) return ms;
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
              code?: number | string;
              status?: string;
              details?: unknown;
              errors?: unknown;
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
            // cools down instead of flipping to reauth. The same structured
            // evidence classifier as HTTP 4xx refusals applies — a quota
            // ErrorInfo reason, usageLimits errors[], code 429, or status
            // RESOURCE_EXHAUSTED — with UNAUTHENTICATED always staying out.
            // A 401 signal (status UNAUTHENTICATED or numeric code 401)
            // always wins, exactly like the HTTP 401 path: it is typed
            // auth_failed (statusCode 401) so the execute recorder flips
            // self-custodied seats to reauth instead of a generic failed.
            const auth = streamError.status === UNAUTHENTICATED_STATUS
              || streamError.code === 401
              || streamError.code === '401';
            const quota = !auth
              && classifyRefusalRecord(streamError as unknown as Record<string, unknown>) === 'quota';
            const retryAfterMs = parseRetryDelayMs(streamError.details);
            yield {
              kind: 'error',
              code: quota ? 'rate_limited' : auth ? 'auth_failed' : String(streamError.code ?? 'sse_error'),
              message: streamError.message ?? 'Cloud Code SSE stream error',
              ...(quota
                ? { statusCode: 429, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
                : auth
                  ? { statusCode: 401 }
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
      // ErrorInfo reason, a usageLimits errors[] reason, or code 429) must
      // never be recorded as an auth failure: only a genuine credential or
      // permission rejection may flip the account toward reauth. An HTTP 401
      // is unconditionally a credential failure — even when its body carries
      // stray quota metadata — and message prose and non-JSON bodies are
      // never quota evidence.
      const bodyText = await response.text().catch(() => '');
      const errorRecord = readErrorRecord(bodyText);
      const retryAfterMs = parseRetryAfterHeaderMs(response.headers.get('Retry-After'))
        ?? (errorRecord ? parseRetryDelayMs(errorRecord.details) : undefined);
      const refusalClass = response.status >= 400 && response.status < 500
        ? classifyRefusalRecordFromBody(errorRecord)
        : undefined;
      if (response.status === 401) {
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
    let authError = false;
    let authStatusCode: number | undefined;
    let streamFailed = false;
    let streamErr: unknown;
    // P0-6: Wrap SSE iteration in try-catch/finally to guarantee recordOutcome
    // on network/stream exceptions AND on consumer break/abort after a
    // terminal error event (the consumer may close the generator at the
    // error yield, skipping any post-loop code).
    try {
      for await (const event of parseCloudCodeSSE(response.body)) {
        // Capture the terminal error before the abort check: when the
        // consumer aborts while the refusal frame is still in flight, the
        // decoded rate limit must still be recorded — the abort must not
        // leave a throttled account unsuppressed.
        if (event.kind === 'error') {
          hasError = true;
          if (event.code === 'rate_limited') {
            quotaError = true;
            quotaRetryAfterMs ??= event.retryAfterMs;
          } else if (event.code === 'auth_failed') {
            authError = true;
            authStatusCode = typeof event.statusCode === 'number' ? event.statusCode : 401;
          }
        }
        if (signal.aborted) {
          return;
        }
        yield event;
      }
    } catch (err) {
      if (signal.aborted) {
        return;
      }
      streamFailed = true;
      streamErr = err;
    } finally {
      // Once a terminal error has been observed, the outcome must land even
      // when the consumer breaks out of the generator or aborts the signal
      // at the error yield: an unrecorded rate-limited refusal would leave
      // a throttled account unsuppressed. `recordOutcome` is idempotent on
      // the real coordinator (first outcome wins); this finally is the only
      // recorder on the error paths. A stream failure that only raced the
      // terminal error (socket teardown after the error frame) must not
      // pollute it: `stream_error` marks only failures without a terminal
      // error event.
      if (quotaError || hasError || streamFailed) {
        await acquisition.recordOutcome({
          status: quotaError ? 'rate_limited' : authError ? 'auth_failed' : 'failed',
          ...(quotaError
            ? {
              providerStatusCode: 429,
              ...(quotaRetryAfterMs !== undefined ? { retryAfterMs: quotaRetryAfterMs } : {}),
            }
            : authError
              ? { providerStatusCode: authStatusCode ?? 401 }
              : {}),
          ...(streamFailed && !quotaError && !hasError ? { errorCode: 'stream_error' } : {}),
        });
      }
    }

    if (streamFailed && !hasError) {
      yield {
        kind: 'error',
        code: 'stream_error',
        message: streamErr instanceof Error ? streamErr.message : String(streamErr),
      };
      return;
    }

    if (!signal.aborted && !quotaError && !hasError) {
      await acquisition.recordOutcome({ status: 'success' });
    }
  }
}
