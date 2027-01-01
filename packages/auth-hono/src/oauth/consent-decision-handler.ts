import type { Context } from 'hono';
import type { OAuthConnectionsStore } from './connections-handler.js';

import type { AuthHonoPorts } from '../ports.js';
import { appendParams, oauthJsonError, redirectOrJson } from './http-utils.js';
import { issueAuthorizedCode } from './issue-authorized-code.js';
import type { OAuthContinuationCodec, OAuthContinuationState } from './state-codec.js';
import { isSubjectAllowed, meetsRequiredAcr } from './authorize-handler.js';
import { resolveOAuthAcr, resolveOAuthSession } from './session-resolver.js';
import { isClientPolicyCurrent } from './client-policy.js';
import { findAuthorizationClient, withAssistantUi } from './assistant-authorization.js';
import type { OAuthAssistants } from './assistant-policy.js';
import type { OauthClientRecord } from './state-store-types.js';
import { isDynamicAssistant, validateRedirectUri } from './redirect-utils.js';
import { isRefreshEligibleClient } from './offline-policy.js';

export interface OAuthConsentHandlerOptions {
  authorizationCodeTtlSeconds?: number;
  connections?: OAuthConnectionsStore;
  assistants?: OAuthAssistants;
  assistantUiBaseUrl?: string;
  consentUrl?: string;
  refreshTokenTtlSeconds?: number;
  /** RFC 9207 authorization-server issuer identifier, echoed as `iss` on the RP redirect. */
  issuer: string;
  ports: AuthHonoPorts;
  stateCodec: OAuthContinuationCodec;
}

export const createOAuthConsentDetailsHandler =
  (options: OAuthConsentHandlerOptions) =>
  async (c: Context): Promise<Response> => {
    const state = c.req.query('state') ?? '';
    const validated = await validateConsentState(c, options, state);
    if (validated instanceof Response) return validated;
    const { client, payload } = validated;
    const product = isDynamicAssistant(client.clientId) ? options.assistants?.product(payload.resource) : undefined;
    const target = product ? new URL(payload.redirectUri) : undefined;
    if (product) c.header('Cache-Control', 'no-store');

    return c.json({
      clientName: client.name,
      redirectUri: payload.redirectUri,
      scopes: payload.scope.split(/\s+/).filter(Boolean),
      ...(product && target ? { assistant: { productName: product.name, returnSite: target.hostname,
        local: target.protocol === 'http:' } } : {}),
      ...(payload.scope.split(/\s+/).includes('offline_access') ? {
        offline: { issuer: options.issuer, resource: payload.resource ?? null,
          audience: payload.resource ?? `${options.issuer}${new URL(c.req.url).pathname.replace(/\/consent$/u, '/userinfo')}`,
          scopes: payload.scope.split(/\s+/).filter(Boolean),
          familyLifetimeDays: product ? Math.round((options.refreshTokenTtlSeconds ?? 1296000) / 86400) : 15 },
      } : {}),
    });
  };

export const createOAuthConsentDecisionHandler =
  (options: OAuthConsentHandlerOptions) =>
  async (c: Context): Promise<Response> => {
    // Accept BOTH a native form POST (x-www-form-urlencoded → the browser follows the resulting
    // 302; the final RP navigation no longer depends on JS once the form is rendered — the
    // prod-regression fix) and a JSON fetch (programmatic clients, 200+JSON). The request's Accept
    // header drives the response shape in redirectOrJson:
    // a native form sends Accept: text/html → 302 navigable; a fetch sends Accept: application/json
    // → 200+JSON.
    const contentType = c.req.header('content-type') ?? '';
    let decision: string | undefined;
    let state: string | undefined;
    if (contentType.includes('form-urlencoded') || contentType.includes('multipart/form-data')) {
      const form = await c.req.parseBody().catch(() => null);
      decision = typeof form?.decision === 'string' ? form.decision : undefined;
      state = typeof form?.state === 'string' ? form.state : undefined;
    } else {
      const json = await c.req.json<{ decision?: string; state?: string }>().catch(() => null);
      decision = json?.decision;
      state = json?.state;
    }
    if (typeof state !== 'string' || !state || !['approve', 'deny'].includes(decision ?? '')) {
      return oauthJsonError(c, 400, 'invalid_request', 'Consent decision and state are required.');
    }

    const validated = await validateConsentState(c, options, state);
    if (validated instanceof Response) return validated;
    const { client, payload } = validated;
    const assistant = isDynamicAssistant(client.clientId);
    if (assistant) {
      c.header('Cache-Control', 'no-store');
      const consentUrl = new URL(withAssistantUi(options).consentUrl ?? '/auth/oauth/consent', c.req.url);
      if (c.req.header('origin') !== consentUrl.origin) {
        return oauthJsonError(c, 403, 'access_denied', 'Approval must come from the consent site.');
      }
      if (decision === 'deny') {
        await options.assistants?.logAgreement(client.clientId, payload.redirectUri, 403);
        return redirectOrJson(c, appendParams(consentUrl.href, { refused: '1' }, c.req.url));
      }
      const store = options.ports.oauthStateStore;
      if (!store.saveAssistantClient || !options.ports.consentStore) {
        return oauthJsonError(c, 503, 'temporarily_unavailable', 'Assistant consent is unavailable.');
      }
      const product = options.assistants?.product(payload.resource);
      if (!product) return oauthJsonError(c, 400, 'invalid_target', 'The requested product is unavailable.');
      const stored = await store.saveAssistantClient({ ...client,
        allowedScopes: [...new Set([...product.scopes, 'offline_access'])], resourceIndicators: [product.resource],
      });
      if (!options.assistants?.allowsGrant(stored, payload.resource, payload.scope) ||
          validateRedirectUri(stored, payload.redirectUri)) {
        return oauthJsonError(c, 400, 'invalid_grant', 'The requested product permissions have changed.');
      }
    }

    if (decision === 'deny') {
      return redirectOrJson(
        c,
        // RFC 9207: echo the AS issuer as `iss` on the access_denied authorization response.
        appendParams(
          payload.redirectUri,
          { error: 'access_denied', iss: options.issuer, state: payload.state },
          c.req.url
        )
      );
    }

    // Persist the grant so subsequent authorize requests for a covered scope set skip consent.
    // Approve-only: a deny never records a grant. Absent consentStore ⇒ legacy (no persistence).
    // ARCH-11 G1c (§4.2.5): record the grant under the org this authorize is scoped to (the tenant
    // `sealContinuation` already derived + sealed). Under strict the adapter keys on it; under
    // alias/shadow it is ignored (byte-identical).
    if (options.ports.consentStore && payload.userId) {
      await options.ports.consentStore.saveGrant(
        payload.userId,
        payload.clientId,
        payload.scope.split(/\s+/).filter(Boolean),
        payload.tenantId ?? undefined,
        payload.scope.split(/\s+/).includes('offline_access')
          ? { issuer: options.issuer, resource: payload.resource ?? null } : undefined,
        options.connections ? { resource: payload.resource ?? null, redirectUri: payload.redirectUri } : undefined
      );
    }

    const response = await issueAuthorizedCode(c, options, payload);
    if (assistant) await options.assistants?.logAgreement(client.clientId, payload.redirectUri, response.status);
    return response;
  };

const validateConsentState = async (
  c: Context,
  options: OAuthConsentHandlerOptions,
  sealedState: string
): Promise<{ payload: OAuthContinuationState & { userId: string }; client: OauthClientRecord } | Response> => {
  const payload = await options.stateCodec.unseal(sealedState);
  if (!payload || !payload.userId || new Date(payload.expiresAt) <= options.ports.clock.now()) {
    return oauthJsonError(c, 400, 'invalid_request', 'OAuth consent state is invalid or expired.');
  }

  const session = await resolveOAuthSession(c.req.raw, options.ports);
  if (!session || session.user.id !== payload.userId) {
    return oauthJsonError(c, 401, 'login_required', 'A valid user session is required.');
  }

  // F7: the session cookie may have been replaced during the consent window
  // (e.g. magic-link login in another tab). Re-check the LIVE session against
  // the client policy before minting a code.
  const client = await findAuthorizationClient(options, payload.clientId);
  if (!client || (payload.scope.split(/\s+/).includes('offline_access') && !isRefreshEligibleClient(client))) {
    return oauthJsonError(c, 400, 'invalid_scope', 'The client is not authorized for offline access.');
  }
  if (isDynamicAssistant(client.clientId) && (session.sessionRecord.id !== payload.sessionId ||
      !options.assistants?.allowsGrant(client, payload.resource, payload.scope) ||
      validateRedirectUri(client, payload.redirectUri))) {
    return oauthJsonError(c, 400, 'invalid_grant', 'The assistant agreement is no longer valid.');
  }
  if (!isClientPolicyCurrent(client, {
    now: options.ports.clock.now(),
    redirectUri: payload.redirectUri,
    resource: payload.resource,
    scope: payload.scope,
  })) {
    return oauthJsonError(c, 400, 'invalid_grant', 'The client is no longer authorized for this request.');
  }
  if (
    !isSubjectAllowed(session.user.id, client?.allowedUserIds) ||
    !meetsRequiredAcr(resolveOAuthAcr(session.sessionRecord), client?.requiredAcr)
  ) {
    return oauthJsonError(c, 403, 'access_denied', 'The current session does not satisfy the client policy.');
  }

  return { payload: { ...payload, userId: payload.userId }, client };
};
