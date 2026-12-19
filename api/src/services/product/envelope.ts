import { randomUUID } from 'node:crypto';

import type { LiveFreshnessV1 } from './freshness';

export const PRODUCT_API_VERSION = 'sentropic.product/v1' as const;
export const PRODUCT_SCHEMA_VERSION = 1 as const;

export const PRODUCT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Sentropic-Api-Version': PRODUCT_API_VERSION,
});

export interface ProductEnvelope {
  readonly apiVersion: typeof PRODUCT_API_VERSION;
  readonly schemaVersion: typeof PRODUCT_SCHEMA_VERSION;
  readonly requestId: string;
  readonly generatedAt: string;
}

export interface ProductEnvelopeOptions {
  readonly requestId?: string;
  readonly now?: Date;
}

/** A product response is a plain description: the route layer owns `c.json(...)`. */
export interface ProductResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

export const toRfc3339Utc = (value: Date): string => {
  const text = value.toISOString();
  if (!RFC3339_UTC.test(text)) throw new Error('timestamp must be RFC 3339 UTC');
  return text;
};

export const isRfc3339Utc = (value: unknown): value is string =>
  typeof value === 'string' && RFC3339_UTC.test(value);

export const createProductEnvelope = (options: ProductEnvelopeOptions = {}): ProductEnvelope => ({
  apiVersion: PRODUCT_API_VERSION,
  schemaVersion: PRODUCT_SCHEMA_VERSION,
  requestId: options.requestId ?? `req_${randomUUID()}`,
  generatedAt: toRfc3339Utc(options.now ?? new Date()),
});

export const productResponse = (
  status: number,
  body: Readonly<Record<string, unknown>>,
  options: ProductEnvelopeOptions = {},
): ProductResponse => ({
  status,
  headers: PRODUCT_HEADERS,
  body: { ...body, ...createProductEnvelope(options) },
});

export interface ProductErrorInput extends ProductEnvelopeOptions {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly remediation: string;
  readonly retriable?: boolean;
  readonly details?: Readonly<Record<string, unknown>> | null;
}

export interface ProductErrorBody {
  readonly code: string;
  readonly message: string;
  readonly retriable: boolean;
  readonly remediation: string;
  readonly details: Readonly<Record<string, unknown>> | null;
}

export const generationExpired409 = (options: ProductEnvelopeOptions = {}): ProductResponse =>
  productErrorResponse({ ...options, status: 409, code: 'CURSOR_GENERATION_EXPIRED',
    message: 'The pinned generation has expired.', remediation: 'Restart the list.' });
export const productErrorResponse = (input: ProductErrorInput): ProductResponse =>
  productResponse(input.status, {
    status: 'error',
    error: {
      code: input.code,
      message: input.message,
      retriable: input.retriable ?? false,
      remediation: input.remediation,
      details: input.details ?? null,
    } satisfies ProductErrorBody,
  }, input);

export interface Unsupported501Input extends ProductEnvelopeOptions {
  readonly capability: string;
  readonly reason: string;
  readonly detail: string;
  readonly plannedLot: string;
  readonly remediation: string;
  readonly freshness: LiveFreshnessV1;
}

export const unsupported501 = (input: Unsupported501Input): ProductResponse =>
  productResponse(501, {
    status: 'unsupported',
    unsupported: {
      code: 'UNSUPPORTED_CAPABILITY',
      capability: input.capability,
      reason: input.reason,
      detail: input.detail,
      plannedLot: input.plannedLot,
      remediation: input.remediation,
    },
    freshness: input.freshness,
  }, input);

export interface Probe200Input extends ProductEnvelopeOptions {
  readonly status: 'ok' | 'degraded' | 'unsupported';
  readonly payload: Readonly<Record<string, unknown>>;
  readonly freshness: LiveFreshnessV1;
}

export const probe200 = (input: Probe200Input): ProductResponse =>
  productResponse(200, {
    ...input.payload,
    status: input.status,
    freshness: input.freshness,
  }, input);

export interface Unavailable503Input extends ProductEnvelopeOptions {
  readonly code: string;
  readonly message: string;
  readonly remediation: string;
  readonly details?: Readonly<Record<string, unknown>> | null;
}

/** A transient outage is retriable by definition; a permanent refusal uses `productErrorResponse`. */
export const unavailable503 = (input: Unavailable503Input): ProductResponse =>
  productErrorResponse({ ...input, status: 503, retriable: true });
