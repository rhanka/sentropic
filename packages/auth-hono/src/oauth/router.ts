import { Hono } from 'hono';
import { connectionBodyLimit, connectionHandler, type OAuthConnectionsStore } from './connections-handler.js';
export type { OAuthConnectionsStore } from './connections-handler.js';
import { createOAuthAssistants, type OAuthAssistantOptions } from './assistant-policy.js';

import { createOAuthAuthorizeHandler, type OAuthAuthorizeHandlerOptions } from './authorize-handler.js';
import {
  createOAuthConsentDecisionHandler,
  createOAuthConsentDetailsHandler,
} from './consent-decision-handler.js';
import { createOAuthEndSessionHandler } from './end-session-handler.js';
import { createOAuthIntrospectHandler } from './introspect-handler.js';
import { createOAuthLoginPolicyHandler } from './login-policy-handler.js';
import { createOAuthRevokeHandler } from './revoke-handler.js';
import { createOAuthTokenHandler } from './token-handler.js';
import { createOAuthUserInfoHandler } from './userinfo-handler.js';
import { createOAuthAuditMiddleware, type OAuthAuditEndpoint, type OAuthAuditLogger } from './audit.js';

export interface CreateOAuthRouterOptions extends OAuthAuthorizeHandlerOptions {
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  assistantOptions?: OAuthAssistantOptions;
  mountRegistration?: boolean;
  connections?: OAuthConnectionsStore;
  authorizationCodeTtlSeconds?: number;
  /**
   * Scope values this router may grant, mirrored from the
   * `scopes_supported` discovery document. The audit middleware logs only
   * listed request scopes; anything else collapses to `unknown_scope_count`.
   */
  scopesSupported?: readonly string[];
  routePrefix?: string;
  /**
   * Optional per-request OAuth outcome audit sink. When set, the router emits
   * exactly one privacy-safe event object per execution on `token`,
   * `authorize` (redirect decision only), `revoke` and `introspect` —
   * status, allowlisted grant/error, allowlisted scopes, strict-validated
   * `client_id`, refresh-issuance flag and duration. The host owns
   * serialization (e.g. one JSON stdout line). Hosts that re-execute the
   * router per request (CM transaction retries) must pass a
   * `createOAuthAuditCapture()` sink and flush it once after the final
   * attempt. Additive and optional: absent means no audit lines, as before.
   */
  oauthAudit?: OAuthAuditLogger;
}

export const createOAuthRouter = (configuration: CreateOAuthRouterOptions): Hono => {
  const options = { ...configuration, assistants: configuration.assistants ??
    (configuration.assistantOptions ? createOAuthAssistants(configuration.assistantOptions) : undefined) };
  const router = new Hono();
  const prefix = normalizeRoutePrefix(options.routePrefix ?? '/oauth');

  if (options.oauthAudit) {
    const audited: OAuthAuditEndpoint[] = ['token', 'authorize', 'revoke', 'introspect'];
    // Membership check against both client stores: a strict-valid id no
    // client owns (e.g. a pasted secret or token) logs as `invalid`, never
    // verbatim. Workload (service) clients live in the service-client store,
    // so it is checked too.
    const isKnownClient = async (clientId: string): Promise<boolean> => {
      try {
        const store = options.ports.oauthStateStore;
        if ((await store.findClient(clientId)) != null) return true;
        return (await store.findServiceClient?.(clientId)) != null;
      } catch {
        return false;
      }
    };
    for (const endpoint of audited) {
      router.use(
        joinRoutePath(prefix, `/${endpoint}`),
        createOAuthAuditMiddleware({
          endpoint,
          logger: options.oauthAudit,
          ...(options.scopesSupported ? { scopesSupported: options.scopesSupported } : {}),
          isKnownClient,
        })
      );
    }
  }

  if (options.mountRegistration !== false) options.assistants?.mountRegistration(router, joinRoutePath(prefix, '/register'));
  router.get(joinRoutePath(prefix, '/authorize'), createOAuthAuthorizeHandler(options));
  router.get(joinRoutePath(prefix, '/login-policy'), createOAuthLoginPolicyHandler(options));
  router.get(joinRoutePath(prefix, '/consent'), createOAuthConsentDetailsHandler(options));
  router.post(joinRoutePath(prefix, '/consent/decision'), createOAuthConsentDecisionHandler(options));
  if (options.connections) {
    router.post(joinRoutePath(prefix, '/connections'), connectionBodyLimit, connectionHandler(options, options.connections, false));
    router.post(joinRoutePath(prefix, '/connections/cut'), connectionBodyLimit, connectionHandler(options, options.connections, true));
  }
  router.post(joinRoutePath(prefix, '/token'), createOAuthTokenHandler(options));
  router.get(joinRoutePath(prefix, '/userinfo'), createOAuthUserInfoHandler(options));
  router.post(joinRoutePath(prefix, '/userinfo'), createOAuthUserInfoHandler(options));
  router.post(joinRoutePath(prefix, '/revoke'), createOAuthRevokeHandler(options));
  router.post(joinRoutePath(prefix, '/introspect'), createOAuthIntrospectHandler(options));
  router.get(joinRoutePath(prefix, '/end_session'), createOAuthEndSessionHandler(options));

  return router;
};

const normalizeRoutePrefix = (prefix: string): string => {
  if (!prefix || prefix === '/') return '';
  return `/${prefix.replace(/^\/+|\/+$/g, '')}`;
};

const joinRoutePath = (prefix: string, path: string): string => {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${prefix}${normalizedPath}`;
};
