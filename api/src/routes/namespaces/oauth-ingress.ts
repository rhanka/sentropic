import {
  createOAuthAuditCapture,
  createOAuthRouter,
  createWellKnownRouter,
  DEFAULT_SCOPES_SUPPORTED,
  isClientPolicyCurrent,
  TOKEN_EXCHANGE_GRANT_TYPE,
  type AuthHonoPorts,
  type OAuthAuditLogger,
} from '@sentropic/auth-hono';
import { ALL_MCP_SCOPES } from '@sentropic/mcp-auth';
import { Hono, type Context } from 'hono';
import {
  OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV,
  parseOAuthClientDocumentsAllowlist,
  type OAuthClientDocumentAllowlistEntry,
} from '../../services/auth/oauth-client-documents';
import { runCmAuthHttp } from './auth/cm-http';

import {
  createSentropicOAuthOptions,
  resolveOAuthIssuer,
} from '../auth/oauth';
import { PRODUCT_API_SCOPES } from './product-discovery';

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
  // The `stp` turn pilot: the IdP grants these on the session-turn resource, so the metadata
  // the same authorization server publishes has to advertise them.
  'session:turn:submit',
  'session:turn:read',
  // CLI5 Audience #1: the product API scopes the discovery document advertises, plus the per-app
  // pages scopes an existing prod token already carries (CLI5 §4.2 Wave 1 item 3).
  ...PRODUCT_API_SCOPES,
  'pages:artifacts:write',
];

const OAUTH_AUDIT_SCOPES_SUPPORTED: readonly string[] = [
  ...DEFAULT_SCOPES_SUPPORTED,
  'offline_access',
  ...OAUTH_ADDITIONAL_SCOPES_SUPPORTED,
];

/**
 * Per-request OAuth audit orchestration for the CM ingress: capture during
 * the staged attempts, flush exactly once after the final outcome.
 *
 * The staged router below re-executes per CM transaction attempt
 * (serialization retries), so its audit sink only CAPTURES. Each attempt
 * starts clean (`routerForAttempt` discards any event staged by an earlier
 * attempt — overwrite alone would leak a stale event when the final attempt
 * emits nothing), and `flush` reconciles the staged event with the published
 * final response: when the final attempt rolled back (the layer converts
 * that to a synthetic 503), the staged status is rewritten to the actual
 * final status with `refresh_issued` reset, so a rolled-back 200 never logs
 * as success. An exception escaping `runCmAuthHttp` (which normally
 * converts failures to responses instead of throwing) deliberately flushes
 * nothing: without a confirmed final response there is no outcome to log,
 * and a staged success could record tokens as issued that never committed.
 */
export interface OAuthIngressAudit {
  /** Sink handed to the staged OAuth router. */
  readonly sink: OAuthAuditLogger;
  /** Wrap the staged-router factory so each CM attempt starts with no pending event. */
  routerForAttempt<TRouter>(createRouter: () => TRouter): TRouter;
  /**
   * Emit the staged event at most once (`take()` clears it). Rewrites a
   * staged success to `finalStatus` with `refresh_issued: false` on
   * mismatch; drops the event when `finalStatus` is undefined.
   */
  flush(finalStatus?: number): void;
}

export const createOAuthIngressAudit = (oauthAudit?: OAuthAuditLogger): OAuthIngressAudit => {
  const capture = createOAuthAuditCapture();
  return {
    sink: capture.sink,
    routerForAttempt(createRouter) {
      capture.take();
      return createRouter();
    },
    flush(finalStatus) {
      if (!oauthAudit) return;
      const event = capture.take();
      if (!event || finalStatus === undefined) return;
      try {
        oauthAudit(finalStatus === event.status
          ? event
          : { ...event, status: finalStatus, refresh_issued: false });
      } catch {
        // Auditing must never break authentication.
      }
    },
  };
};

export const createSentropicOAuthIngress = (publicPath: string, oauthAudit?: OAuthAuditLogger): Hono => {
  const ingress = new Hono();
  const forward = async (c: Context) => {
    const audit = createOAuthIngressAudit(oauthAudit);
    let response: Response | undefined;
    try {
      response = await runCmAuthHttp(c, null, binding => audit.routerForAttempt(() => createOAuthRouter({
        ...createSentropicOAuthOptions(c.req.raw),
        ports: binding.ports,
        routePrefix: publicPath,
        scopesSupported: OAUTH_AUDIT_SCOPES_SUPPORTED,
        ...(oauthAudit ? { oauthAudit: audit.sink } : {}),
      })), undefined, { readOnly: c.req.method === 'GET' && (c.req.path.endsWith('/consent') || c.req.path.endsWith('/login-policy')) });
      return response;
    } finally {
      // try/finally (not try/catch): a failed request still returns its
      // error response above, so this flushes the normal path exactly once;
      // if runCmAuthHttp itself threw, response stays undefined and flush
      // deliberately drops the staged event (see createOAuthIngressAudit).
      audit.flush(response?.status);
    }
  };

  for (const [method, path] of OAUTH_ROUTES) ingress.on(method, path, forward);
  return ingress;
};

/**
 * True only while at least one allowlisted entry has a usable provisioned
 * row: the row still carries that entry's document URL and a digest, and
 * its last document check is fresh. Discovery support is decided per
 * request from this, never from the boot-time env alone.
 */
const hasUsableManagedClient = async (
  ports: AuthHonoPorts,
  entries: readonly OAuthClientDocumentAllowlistEntry[],
): Promise<boolean> => {
  const now = ports.clock.now();
  for (const entry of entries) {
    const client = await ports.oauthStateStore.findClient(entry.clientId);
    if (client?.clientMetadataDocumentUrl === entry.documentUrl
      && client.clientMetadataDocumentDigest
      && isClientPolicyCurrent(client, { now })) {
      return true;
    }
  }
  return false;
};

export const createSentropicWellKnownIngress = (oauthPublicPath: string): Hono => {
  // Parsed once here so a malformed allowlist fails loudly at startup.
  const documentEntries = parseOAuthClientDocumentsAllowlist(
    process.env[OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV],
  );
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
      const shell = new Hono();
      shell.all('*', async () => {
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
          // Advertised only while an allowlisted client has a usable row.
          clientIdMetadataDocumentSupported: await hasUsableManagedClient(binding.ports, documentEntries),
        });
        return wellKnown.fetch(target.clone());
      });
      return shell;
    });
  };

  ingress.get('/openid-configuration', forward('/openid-configuration'));
  ingress.get('/oauth-authorization-server', forward('/oauth-authorization-server'));
  ingress.get('/jwks.json', forward('/jwks.json'));
  return ingress;
};
