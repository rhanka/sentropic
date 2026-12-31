import type { MiddlewareHandler } from 'hono';

import { DEFAULT_SCOPES_SUPPORTED } from './wellknown-handler.js';

/**
 * OAuth endpoint outcome audit. A Hono middleware snapshots allowlisted
 * request fields, then emits one privacy-safe event object per EXECUTION on
 * the audited endpoints (`token`, `authorize`, `revoke`, `introspect`).
 * The host owns serialization (e.g. one JSON stdout line); auth-hono never
 * writes output itself.
 *
 * Exactly-once per REQUEST is a host responsibility: the CM ingress
 * re-executes the staged router per transaction attempt (serialization
 * retries), so it must pass a `createOAuthAuditCapture()` sink into the
 * router and flush `take()` once, after commit/publication — the last
 * attempt wins and rolled-back attempts stay silent. Direct (single-run)
 * hosts can pass their sink straight through: one execution is one request.
 *
 * Privacy: the event carries an explicit allowlist of fields only. Request
 * and response bodies are inspected for the presence/shape of allowlisted
 * protocol fields — never copied. In particular the event NEVER contains
 * tokens (access, refresh, subject, actor, id), authorization codes,
 * `code_verifier`, client secrets, assertion bodies, `Authorization`
 * headers, cookies, IPs, emails, subject ids, `error_description`
 * (which can echo caller input), redirect targets, or authorization
 * `code`/`state` values.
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
  /**
   * Public client identifier: strict-charset, length-bounded, and confirmed
   * against the client store. The fixed marker `invalid` replaces any
   * missing, malformed, off-charset, oversized, or unknown claimed id — the
   * raw attacker-controlled value is never logged. Absent when no id was
   * claimed at all.
   */
  client_id?: string;
  /** OAuth error code, restricted to the closed RFC 6749/8707 set (`unknown` fallback). */
  error?: string;
  /**
   * Requested scopes inside the router's configured `scopes_supported`
   * allowlist (or the granted response scope on success), sorted and capped.
   * Anything else collapses to `unknown_scope_count`, never the raw strings.
   */
  scopes: string[];
  /** Count of requested scope values outside the allowlist (omitted when zero). */
  unknown_scope_count?: number;
  /** True when the JSON response carries a `refresh_token` (presence only, never the value). */
  refresh_issued: boolean;
  /** Handler wall time in whole milliseconds. */
  duration_ms: number;
}

/** Host-owned sink: receives one event per audited execution. Must never throw. */
export type OAuthAuditLogger = (event: OAuthAuditEvent) => void;

/**
 * Per-request capture for hosts that execute the staged router more than
 * once per request (CM transaction retries). Pass `sink` into the router so
 * every attempt overwrites the pending event, then call `take()` exactly
 * once after the final attempt commits — rolled-back attempts never reach
 * the real sink, so the request logs exactly one line: the final outcome.
 * When the staged router is recreated per attempt, discard (`take()` and
 * drop) before each attempt: overwrite alone leaves a previous attempt's
 * event pending when the final attempt emits nothing.
 */
export const createOAuthAuditCapture = (): {
  sink: OAuthAuditLogger;
  take: () => OAuthAuditEvent | undefined;
} => {
  let pending: OAuthAuditEvent | undefined;
  return {
    sink: (event) => {
      pending = event;
    },
    take: () => {
      const event = pending;
      pending = undefined;
      return event;
    },
  };
};

/**
 * Strict public client-id shape: bounded, printable, URL-safe. `/` is allowed
 * because a client id may be the https address of its metadata. Anything a
 * client store would never issue (secrets, tokens, control characters,
 * multi-KB blobs) fails and logs as `invalid` instead of verbatim.
 */
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;

/** Fixed marker logged in place of any unusable claimed client id. */
const INVALID_CLIENT_ID = 'invalid';

/** Pre-handler form snapshot cap: larger bodies skip the snapshot (fields stay absent). */
const MAX_FORM_SNAPSHOT_BYTES = 16 * 1024;

/** Hard cap on logged scope values; the excess collapses into the unknown count. */
const MAX_LOGGED_SCOPES = 32;

const OAUTH_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'invalid_scope',
  'invalid_target',
  'unauthorized_client',
  'unsupported_grant_type',
  'unsupported_response_type',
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

const sanitizeError = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return OAUTH_ERROR_CODES.has(value) ? value : 'unknown';
};

const sanitizeGrantType = (value: string | null): string | undefined => {
  if (!value) return undefined;
  return GRANT_TYPES.has(value) ? value : 'unknown';
};

const sanitizeClientId = (value: string | null | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined;
  return CLIENT_ID_PATTERN.test(value) ? value : undefined;
};

/** Request scopes filtered through the allowlist; outsiders collapse to a count. */
const sanitizeRequestScopes = (
  value: string | null | undefined,
  allowlist: ReadonlySet<string>,
): { scopes: string[]; unknownCount: number } => {
  const requested = [...new Set((value ?? '').split(/\s+/).filter(Boolean))].sort();
  const scopes: string[] = [];
  let unknownCount = 0;
  for (const scope of requested) {
    if (allowlist.has(scope) && scopes.length < MAX_LOGGED_SCOPES) scopes.push(scope);
    else unknownCount += 1;
  }
  return { scopes, unknownCount };
};

/**
 * Granted response scope: server-validated (the handler checked it against
 * the client/policy before issuing), so it is logged as-is, capped in count.
 */
const sanitizeGrantedScopes = (value: string): string[] =>
  [...new Set(value.split(/\s+/).filter(Boolean))].sort().slice(0, MAX_LOGGED_SCOPES);

interface BasicClientId {
  /** A Basic credential was presented (well-formed or not). */
  present: boolean;
  /** Strict-validated client id; absent when malformed, off-charset, or oversized. */
  clientId?: string;
}

/**
 * Extract the public `client_id` from a Basic `Authorization` header. The
 * secret half and any malformed value (undecodable, no colon) are never
 * returned — the caller logs `invalid` for those instead.
 */
const clientIdFromBasicAuth = (authorization: string | null | undefined): BasicClientId => {
  if (!authorization?.startsWith('Basic ')) return { present: false };
  try {
    const decoded = atob(authorization.slice('Basic '.length).trim());
    const separator = decoded.indexOf(':');
    if (separator < 0) return { present: true };
    return { present: true, clientId: sanitizeClientId(decodeURIComponent(decoded.slice(0, separator))) };
  } catch {
    return { present: true };
  }
};

const isFormSnapshotEligible = (contentType: string | null | undefined): boolean => {
  // Handlers parse the token body as a urlencoded form regardless of the
  // header, and callers may post URLSearchParams with no content-type at
  // all, so a missing header still snapshots. An explicit non-form media
  // type (e.g. application/json) skips the snapshot; parameters (charset)
  // and letter case are ignored when comparing.
  if (contentType == null || contentType.trim() === '') return true;
  const mediaType = contentType.split(';', 1).at(0) ?? '';
  return mediaType.trim().toLowerCase() === 'application/x-www-form-urlencoded';
};

/**
 * Snapshot a urlencoded form body without unbounded buffering: skip fast on
 * a declared over-cap `content-length`, and stream-cap the read so a lying
 * or missing header cannot blow memory either. Returns null when the body
 * must not be inspected (over cap or unreadable) — the caller then leaves
 * the snapshot fields absent. Never consumes the original request.
 */
const snapshotCappedForm = async (raw: Request, capBytes: number): Promise<string | null> => {
  const declared = Number(raw.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > capBytes) return null;
  let clone: Request;
  try {
    clone = raw.clone();
  } catch {
    return null;
  }
  if (!clone.body) return '';
  const reader = clone.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > capBytes) {
        // Fire-and-forget: awaiting cancel() on this cloned tee branch can
        // hang while the sibling branch (the downstream handler, the only
        // other consumer) is still unconsumed, stalling the request before
        // the handler runs. The snapshot is skipped regardless. No other
        // await below can block on the sibling: the remaining reads pull
        // from the tee source (which buffers for the unconsumed branch),
        // and the decode/lookup steps touch no stream.
        reader.cancel().catch(() => {
          // Ignore cancellation failures; the snapshot is skipped regardless.
        });
        return null;
      }
      chunks.push(part.value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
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
  /**
   * Scope values this router may grant (`scopes_supported`). Request scopes
   * outside it collapse to `unknown_scope_count`. Defaults to the OIDC core
   * plus `offline_access`.
   */
  scopesSupported?: readonly string[];
  /**
   * Client-store membership check wired by the router. A strict-valid id the
   * store does not know (smuggled token/secret) logs as `invalid`; lookup
   * failures fail closed the same way.
   */
  isKnownClient?: (clientId: string) => Promise<boolean>;
}

/**
 * Single audit middleware for one OAuth endpoint. Emits exactly one event
 * per execution, including thrown (5xx) outcomes. Logging failures are
 * swallowed so auditing can never break authentication.
 */
export const createOAuthAuditMiddleware = (options: OAuthAuditMiddlewareOptions): MiddlewareHandler => {
  const { endpoint, logger } = options;
  const allowlist = new Set(options.scopesSupported ?? [...DEFAULT_SCOPES_SUPPORTED, 'offline_access']);
  const isKnownClient = options.isKnownClient;
  return async (c, next) => {
    const start = Date.now();
    const method = c.req.method;
    const baseUrl = c.req.url;

    // Snapshot the allowlisted request fields BEFORE the handler consumes the
    // body. The raw body clone is parsed locally and never forwarded anywhere.
    let grantType: string | undefined;
    let clientId: string | undefined;
    let clientIdInvalid = false;
    let scopes: string[] = [];
    let unknownScopeCount = 0;
    try {
      if (endpoint === 'authorize') {
        const query = new URL(c.req.url).searchParams;
        const claimed = query.get('client_id');
        if (claimed !== null) {
          const clean = sanitizeClientId(claimed);
          if (clean === undefined) clientIdInvalid = true;
          else clientId = clean;
        }
        const requested = sanitizeRequestScopes(query.get('scope'), allowlist);
        scopes = requested.scopes;
        unknownScopeCount = requested.unknownCount;
      } else if (method === 'POST' && isFormSnapshotEligible(c.req.header('content-type'))) {
        const snapshot = await snapshotCappedForm(c.req.raw, MAX_FORM_SNAPSHOT_BYTES);
        const form = snapshot !== null ? new URLSearchParams(snapshot) : null;
        if (form && endpoint === 'token') {
          grantType = sanitizeGrantType(form.get('grant_type'));
          const requested = sanitizeRequestScopes(form.get('scope'), allowlist);
          scopes = requested.scopes;
          unknownScopeCount = requested.unknownCount;
        }
        // Handlers prefer Basic credentials over form fields, so the audit
        // does too; a malformed Basic never falls back to the form value.
        const basic = clientIdFromBasicAuth(c.req.header('authorization'));
        if (basic.present) {
          if (basic.clientId === undefined) clientIdInvalid = true;
          else clientId = basic.clientId;
        } else if (form) {
          const claimed = form.get('client_id');
          if (claimed !== null) {
            const clean = sanitizeClientId(claimed);
            if (clean === undefined) clientIdInvalid = true;
            else clientId = clean;
          }
        }
      } else {
        const basic = clientIdFromBasicAuth(c.req.header('authorization'));
        if (basic.present) {
          if (basic.clientId === undefined) clientIdInvalid = true;
          else clientId = basic.clientId;
        }
      }
      // A strict-valid id the store does not know is attacker-controlled
      // input (e.g. a pasted refresh token), not a client: never log it raw.
      if (clientId !== undefined && isKnownClient) {
        let known = false;
        try {
          known = await isKnownClient(clientId);
        } catch {
          known = false;
        }
        if (!known) {
          clientId = undefined;
          clientIdInvalid = true;
        }
      }
    } catch {
      // Fall through with whatever was extracted; the request still runs.
    }

    let status = 500;
    try {
      await next();
      status = c.res.status;
    } catch (thrown) {
      emit({ status, start, method, endpoint, grantType, clientId, clientIdInvalid, scopes, unknownScopeCount, logger });
      throw thrown;
    }

    // Inspect the OUTCOME only: error code (allowlisted), scope string, and
    // the presence of a refresh_token key. Secret values are never read out.
    let error: string | undefined;
    let refreshIssued = false;
    try {
      if (status >= 300 && status < 400) {
        error = errorFromRedirect(c.res.headers.get('Location'), baseUrl);
      } else {
        const body = (await c.res.clone().json().catch(() => null)) as Record<string, unknown> | null;
        if (body && typeof body === 'object') {
          error = sanitizeError(body.error);
          refreshIssued = typeof body.refresh_token === 'string';
          if (typeof body.scope === 'string') {
            scopes = sanitizeGrantedScopes(body.scope);
          }
          // The introspect response echoes the authenticated client id from
          // server state: prefer it over the pre-handler claim when present.
          if (endpoint === 'introspect' && typeof body.client_id === 'string') {
            const echoed = sanitizeClientId(body.client_id);
            if (echoed !== undefined) {
              clientId = echoed;
              clientIdInvalid = false;
            }
          }
        }
      }
    } catch {
      // Fall through with the status-only outcome.
    }

    emit({
      status, start, method, endpoint, grantType, clientId, clientIdInvalid, scopes,
      unknownScopeCount, error, refreshIssued, logger,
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
  clientIdInvalid: boolean;
  scopes: string[];
  unknownScopeCount: number;
  error?: string;
  refreshIssued?: boolean;
  logger: OAuthAuditLogger;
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
  const clientId = input.clientId ?? (input.clientIdInvalid ? INVALID_CLIENT_ID : undefined);
  if (clientId !== undefined) event.client_id = clientId;
  if (input.error !== undefined) event.error = input.error;
  if (input.unknownScopeCount > 0) event.unknown_scope_count = input.unknownScopeCount;
  try {
    input.logger(event);
  } catch {
    // Auditing must never break authentication.
  }
};
