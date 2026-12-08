import type { MiddlewareHandler } from 'hono';

/**
 * OAuth endpoint outcome audit. A single Hono middleware emits exactly one
 * JSON-safe event object per request on the audited endpoints (`token`,
 * `authorize`, `revoke`, `introspect`). The host (e.g. the standalone IdP)
 * serializes the event to one stdout line; auth-hono never writes output
 * itself.
 *
 * Privacy: the event carries an explicit allowlist of fields only. Request
 * and response bodies are inspected for the presence/shape of allowlisted
 * protocol fields — never copied. In particular the event NEVER contains
 * tokens (access, refresh, subject, actor, id), authorization codes,
 * `code_verifier`, client secrets, assertion bodies, `Authorization`
 * headers, cookies, IPs, emails, subject ids, or `error_description`
 * (which can echo caller input back).
 */

/** Endpoints covered by the outcome audit (redirect decision only on `authorize`). */
export type OAuthAuditEndpoint = 'token' | 'authorize' | 'revoke' | 'introspect';

export interface OAuthAuditEvent {
  /** ISO-8601 timestamp of the request. */
  time: string;
  /** Audited endpoint short name (no route prefix). */
  endpoint: OAuthAuditEndpoint;
  /** HTTP method as received (`GET`, `POST`, ...). */
  method: string;
  /** HTTP status of the outcome (redirect status included). */
  status: number;
  /** Token endpoint only: the requested grant type, allowlisted. */
  grant_type?: string;
  /** Public client identifier (safe to log); decoded from Basic auth or the form/query. */
  client_id?: string;
  /** OAuth error code, restricted to the closed RFC 6749/8693 set (`unknown` fallback). */
  error?: string;
  /** Internal reason code, only when it exists and belongs to the closed safe set. */
  reason?: string;
  /** Requested (or granted, on introspect success) scopes, sorted and deduplicated. */
  scopes: string[];
  /** True when the JSON response carries a `refresh_token` (presence only, never the value). */
  refresh_issued: boolean;
  /** TTL bucket of the issued refresh family (`short`/`standard`/`extended`), when issued. */
  refresh_ttl_class?: string;
  /** Handler wall time in whole milliseconds. */
  duration_ms: number;
}

/** Host-owned sink: receives one event per audited request. Must never throw. */
export type OAuthAuditLogger = (event: OAuthAuditEvent) => void;

const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 1296000;

/**
 * Bucket a refresh-token TTL into a coarse class so the audit line carries
 * lifetime information without leaking exact deployment values.
 */
export const classifyRefreshTtlClass = (ttlSeconds?: number): string | undefined => {
  if (ttlSeconds == null || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return undefined;
  if (ttlSeconds <= 86400) return 'short';
  if (ttlSeconds <= DEFAULT_REFRESH_TOKEN_TTL_SECONDS) return 'standard';
  return 'extended';
};

const OAUTH_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'invalid_scope',
  'invalid_target',
  'unauthorized_client',
  'unsupported_grant_type',
  'access_denied',
  'invalid_dpop_proof',
  'login_required',
  'consent_required',
  'account_selection_required',
  'temporarily_unavailable',
]);

const GRANT_TYPES = new Set([
  'authorization_code',
  'refresh_token',
  'client_credentials',
  'urn:ietf:params:oauth:grant-type:token-exchange',
]);

/**
 * Internal reason codes that are safe to log: fixed host-side enum values,
 * never caller input. Anything else is dropped rather than echoed.
 */
const INTERNAL_REASONS = new Set(['reuse_detected', 'policy_denied', 'explicit_revoke']);

const sanitizeError = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return OAUTH_ERROR_CODES.has(value) ? value : 'unknown';
};

const sanitizeGrantType = (value: string | null): string | undefined => {
  if (!value) return undefined;
  return GRANT_TYPES.has(value) ? value : 'unknown';
};

const sanitizeReason = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return INTERNAL_REASONS.has(value) ? value : undefined;
};

const sanitizeScopes = (value: string | null | undefined): string[] =>
  [...new Set((value ?? '').split(/\s+/).filter(Boolean))].sort();

const sanitizeClientId = (value: string | null | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** Extract the public `client_id` from a Basic `Authorization` header (value never logged). */
const clientIdFromBasicAuth = (authorization: string | null | undefined): string | undefined => {
  if (!authorization?.startsWith('Basic ')) return undefined;
  try {
    const decoded = atob(authorization.slice('Basic '.length).trim());
    const separator = decoded.indexOf(':');
    const rawId = separator >= 0 ? decoded.slice(0, separator) : decoded;
    try {
      return sanitizeClientId(decodeURIComponent(rawId));
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  }
};

const errorFromRedirect = (location: string | null, baseUrl: string): string | undefined => {
  if (!location) return undefined;
  try {
    // The Location itself is NEVER logged (it can carry a code/state); only
    // the allowlisted `error` parameter is extracted.
    return sanitizeError(new URL(location, baseUrl).searchParams.get('error'));
  } catch {
    return undefined;
  }
};

export interface OAuthAuditMiddlewareOptions {
  endpoint: OAuthAuditEndpoint;
  logger: OAuthAuditLogger;
  refreshTokenTtlSeconds?: number;
}

/**
 * Single audit middleware for one OAuth endpoint. Emits exactly one event per
 * request, including thrown (5xx) outcomes. Logging failures are swallowed so
 * auditing can never break authentication.
 */
export const createOAuthAuditMiddleware = (options: OAuthAuditMiddlewareOptions): MiddlewareHandler => {
  const { endpoint, logger } = options;
  return async (c, next) => {
    const start = Date.now();
    const method = c.req.method;
    const baseUrl = c.req.url;

    // Snapshot the allowlisted request fields BEFORE the handler consumes the
    // body. The raw body clone is parsed locally and never forwarded anywhere.
    let grantType: string | undefined;
    let clientId: string | undefined;
    let scopes: string[] = [];
    try {
      if (endpoint === 'authorize') {
        const query = new URL(c.req.url).searchParams;
        clientId = sanitizeClientId(query.get('client_id'));
        scopes = sanitizeScopes(query.get('scope'));
      } else if (method === 'POST') {
        const form = new URLSearchParams(await c.req.raw.clone().text());
        if (endpoint === 'token') {
          grantType = sanitizeGrantType(form.get('grant_type'));
          scopes = sanitizeScopes(form.get('scope'));
        }
        clientId = sanitizeClientId(form.get('client_id')) ?? clientIdFromBasicAuth(c.req.header('authorization'));
      } else {
        clientId = clientIdFromBasicAuth(c.req.header('authorization'));
      }
    } catch {
      // Fall through with whatever was extracted; the request still runs.
    }

    let status = 500;
    try {
      await next();
      status = c.res.status;
    } catch (thrown) {
      emit({ status, start, method, endpoint, grantType, clientId, scopes, logger, refreshTtlSeconds: options.refreshTokenTtlSeconds });
      throw thrown;
    }

    // Inspect the OUTCOME only: error code (allowlisted), scope string, and
    // the presence of a refresh_token key. Secret values are never read out.
    let error: string | undefined;
    let reason: string | undefined;
    let refreshIssued = false;
    try {
      if (status >= 300 && status < 400) {
        error = errorFromRedirect(c.res.headers.get('Location'), baseUrl);
      } else {
        const body = (await c.res.clone().json().catch(() => null)) as Record<string, unknown> | null;
        if (body && typeof body === 'object') {
          error = sanitizeError(body.error);
          reason = sanitizeReason(body.reason ?? body.revokedReason);
          refreshIssued = typeof body.refresh_token === 'string';
          if (typeof body.scope === 'string') {
            const granted = sanitizeScopes(body.scope);
            if (granted.length > 0) scopes = granted;
          }
        }
      }
    } catch {
      // Fall through with the status-only outcome.
    }

    emit({
      status, start, method, endpoint, grantType, clientId, scopes,
      error, reason, refreshIssued, logger, refreshTtlSeconds: options.refreshTokenTtlSeconds,
    });
  };
};

const emit = (input: {
  status: number;
  start: number;
  method: string;
  endpoint: OAuthAuditEndpoint;
  grantType?: string;
  clientId?: string;
  scopes: string[];
  error?: string;
  reason?: string;
  refreshIssued?: boolean;
  logger: OAuthAuditLogger;
  refreshTtlSeconds?: number;
}): void => {
  const refreshIssued = input.refreshIssued === true;
  const event: OAuthAuditEvent = {
    time: new Date(input.start).toISOString(),
    endpoint: input.endpoint,
    method: input.method,
    status: input.status,
    scopes: input.scopes,
    refresh_issued: refreshIssued,
    duration_ms: Date.now() - input.start,
  };
  if (input.grantType !== undefined) event.grant_type = input.grantType;
  if (input.clientId !== undefined) event.client_id = input.clientId;
  if (input.error !== undefined) event.error = input.error;
  if (input.reason !== undefined) event.reason = input.reason;
  if (refreshIssued) {
    const ttlClass = classifyRefreshTtlClass(input.refreshTtlSeconds ?? DEFAULT_REFRESH_TOKEN_TTL_SECONDS);
    if (ttlClass) event.refresh_ttl_class = ttlClass;
  }
  try {
    input.logger(event);
  } catch {
    // Auditing must never break authentication.
  }
};
