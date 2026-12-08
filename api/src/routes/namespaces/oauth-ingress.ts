import {
  createOAuthAuditCapture,
  createOAuthRouter,
  createWellKnownRouter,
  DEFAULT_SCOPES_SUPPORTED,
  TOKEN_EXCHANGE_GRANT_TYPE,
  type OAuthAuditLogger,
} from '@sentropic/auth-hono';
import { ALL_MCP_SCOPES } from '@sentropic/mcp-auth';
import { Hono, type Context } from 'hono';
import { runCmAuthHttp } from './auth/cm-http';

import {
  createSentropicOAuthOptions,
  resolveOAuthIssuer,
} from '../auth/oauth';

const OAUTH_ROUTES = [
  ['GET', '/authorize'],
  ['GET', '/login-policy'],
  ['GET', '/consent'],
  ['POST', '/consent/decision'],
  ['POST', '/token'],
  ['GET', '/userinfo'],
  ['POST', '/userinfo'],
  ['POST', '/revoke'],
  ['POST', '/introspect'],
  ['GET', '/end_session'],
] as const;

/**
 * Scope values the OAuth audit allowlist grants: the discovery
 * `scopes_supported` union plus `offline_access` (grantable but deliberately
 * absent from the metadata base document). Request scopes outside this list
 * collapse to `unknown_scope_count`, never the raw strings.
 */
const OAUTH_ADDITIONAL_SCOPES_SUPPORTED: readonly string[] = [
  ...ALL_MCP_SCOPES,
  'immo:read',
  'immo:search',
  'immo:documents:read',
  'immo:artifacts:read',
  'immo:artifacts:write',
  'immo:signals:write',
];

const OAUTH_AUDIT_SCOPES_SUPPORTED: readonly string[] = [
  ...DEFAULT_SCOPES_SUPPORTED,
  'offline_access',
  ...OAUTH_ADDITIONAL_SCOPES_SUPPORTED,
];

export const createSentropicOAuthIngress = (publicPath: string, oauthAudit?: OAuthAuditLogger): Hono => {
  const ingress = new Hono();
  const forward = async (c: Context) => {
    // The staged router below re-executes per CM transaction attempt
    // (serialization retries), so its audit sink only CAPTURES: every attempt
    // overwrites the pending event and this flushes exactly one line per
    // request, after commit/publication. Rolled-back attempts (including
    // phantom 200s that never commit) stay silent.
    const capture = createOAuthAuditCapture();
    const response = await runCmAuthHttp(c, null, binding => createOAuthRouter({
      ...createSentropicOAuthOptions(c.req.raw),
      ports: binding.ports,
      routePrefix: publicPath,
      scopesSupported: OAUTH_AUDIT_SCOPES_SUPPORTED,
      ...(oauthAudit ? { oauthAudit: capture.sink } : {}),
    }), undefined, { readOnly: c.req.method === 'GET' && (c.req.path.endsWith('/consent') || c.req.path.endsWith('/login-policy')) });
    if (oauthAudit) {
      const event = capture.take();
      if (event) {
        try {
          oauthAudit(event);
        } catch {
          // Auditing must never break authentication.
        }
      }
    }
    return response;
  };

  for (const [method, path] of OAUTH_ROUTES) ingress.on(method, path, forward);
  return ingress;
};

export const createSentropicWellKnownIngress = (oauthPublicPath: string): Hono => {
  const ingress = new Hono();
  const forward = (path: string) => (c: Context): Response | Promise<Response> => {
    const url = new URL(c.req.url);
    const clientId = url.searchParams.get('client_id');
    url.pathname = path;
    url.search = '';
    if (clientId) url.searchParams.set('client_id', clientId);
    const target = new Request(url, { headers: c.req.raw.headers, method: 'GET' });
    // The store ports are attempt-bound like every other OAuth route: the host
    // bag has no transaction, so metadata reads run inside the CM attempt and
    // see the canonical path through a single-route shell.
    return runCmAuthHttp(c, null, binding => {
      const wellKnown = createWellKnownRouter({
        issuer: resolveOAuthIssuer(c.req.raw),
        oauthPathPrefix: oauthPublicPath,
        ports: binding.ports,
        // MCP Protected Resource Metadata remains owned by createMcpAuth; this AS
        // projection only advertises the MCP scopes its allowlisted clients may receive.
        // 2-IdP: the host side of Lot 3's scope correction — the union of generic MCP
        // scopes and the grantable Immo scopes. Metadata is descriptive and never
        // replaces client `allowedScopes`. The artifact scopes are granted by the
        // preprod immo-mcp client only (idp-identity-sync preprod divergence).
        additionalGrantTypesSupported: [TOKEN_EXCHANGE_GRANT_TYPE],
        additionalScopesSupported: OAUTH_ADDITIONAL_SCOPES_SUPPORTED,
      });
      const shell = new Hono();
      shell.all('*', () => wellKnown.fetch(target.clone()));
      return shell;
    });
  };

  ingress.get('/openid-configuration', forward('/openid-configuration'));
  ingress.get('/oauth-authorization-server', forward('/oauth-authorization-server'));
  ingress.get('/jwks.json', forward('/jwks.json'));
  return ingress;
};
