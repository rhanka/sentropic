import { Hono } from 'hono';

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
  refreshTokenTtlSeconds?: number;
  authorizationCodeTtlSeconds?: number;
  routePrefix?: string;
  /**
   * Optional per-request OAuth outcome audit sink. When set, the router emits
   * exactly one privacy-safe event object per request on `token`, `authorize`
   * (redirect decision only), `revoke` and `introspect` — status, allowlisted
   * grant/error/scopes, `client_id`, refresh-issuance flag and duration. The
   * host owns serialization (e.g. one JSON stdout line). Additive and
   * optional: absent means no audit lines, as before.
   */
  oauthAudit?: OAuthAuditLogger;
}

export const createOAuthRouter = (options: CreateOAuthRouterOptions): Hono => {
  const router = new Hono();
  const prefix = normalizeRoutePrefix(options.routePrefix ?? '/oauth');

  if (options.oauthAudit) {
    const audited: OAuthAuditEndpoint[] = ['token', 'authorize', 'revoke', 'introspect'];
    for (const endpoint of audited) {
      router.use(
        joinRoutePath(prefix, `/${endpoint}`),
        createOAuthAuditMiddleware({
          endpoint,
          logger: options.oauthAudit,
          refreshTokenTtlSeconds: options.refreshTokenTtlSeconds,
        })
      );
    }
  }

  router.get(joinRoutePath(prefix, '/authorize'), createOAuthAuthorizeHandler(options));
  router.get(joinRoutePath(prefix, '/login-policy'), createOAuthLoginPolicyHandler(options));
  router.get(joinRoutePath(prefix, '/consent'), createOAuthConsentDetailsHandler(options));
  router.post(joinRoutePath(prefix, '/consent/decision'), createOAuthConsentDecisionHandler(options));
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
