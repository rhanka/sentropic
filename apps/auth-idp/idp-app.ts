// PLACEHOLDER LOCATION (BR-39m / fork F5): the standalone IdP service name,
// directory, and domain are NOT yet user-validated. `apps/auth-idp/`,
// service alias `auth-idp`, and domain `auth.sent-tech.ca` are provisional and
// MUST be confirmed with the user before merge (feedback_no_unvalidated_naming).
//
// Phase A0 (BR-39m): a THIN standalone IdP composition that REUSES the existing
// auth surface with ZERO new auth code. It mounts the reusable Cluster Mesh
// auth, session, and OAuth modules — all backed by the shared-DB Postgres
// adapters and the JWKS adapter — onto a fresh Hono app.
//
// SHARED PHYSICAL DB (fork F1+F3 default): this module imports the SAME db
// client and routers used by `api/`. It does NOT create a new database, does
// NOT run a new migration, and does NOT move/alter `users`/`user_sessions`.
// The physical `users` extraction + main-app OIDC cutover are deferred to
// Phase D. The IdP is the LOGICAL owner of identity while sharing the physical
// store with the product app.
//
// Reversibility: deleting `apps/auth-idp/` removes the standalone shell with no
// schema side effects. The configured workstation clients stay in the database: set
// OAUTH_WORKSTATION_CLIENTS_JSON to [] and restart once before. The product API (`api/src/app.ts`) is untouched and
// keeps serving the same auth surface in-app.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { createClusterMeshPlugin } from '@sentropic/cluster-mesh';

import { createSentropicOAuthAssistants } from '../../api/src/routes/auth/oauth';
import { logger } from '../../api/src/logger';
import { oauthWebResume } from './oauth-web-resume';
import { env } from '../../api/src/config/env';
import { applyAuthRateLimiters } from '../../api/src/middleware/auth-rate-limiters';
import { isOriginAllowed, parseAllowedOrigins } from '../../api/src/utils/cors';
import { clusterMeshAdapter } from '../../api/src/services/cluster-mesh-adapter';
import { createIdpSessionModule } from '../../api/src/routes/namespaces/session';
import {
  createOAuthNamespaceModule,
  createOAuthWellKnownProjection,
} from '../../api/src/routes/namespaces/oauth';
import { idpAuthPlugin } from '../../api/src/routes/namespaces/auth';
import { createRemoteEvidenceRouter, type RemoteEvidenceRoutePorts } from '../../api/src/routes/auth/remote-evidence';
import { createRemoteIdpEvidencePorts } from '../../api/src/services/auth/remote-idp';
import { createRemoteRevocationRouter } from '../../api/src/routes/auth/remote-revocation';
import { remoteRevocationError } from '../../api/src/services/auth/remote-revocation-error';

// BR-39m A0-bis — the human-facing login/register/magic-link/consent screens are
// a minimal SvelteKit static front (apps/auth-idp/web) built to `web/build` with
// the SPA fallback `404.html`. The IdP serves that bundle SAME-ORIGIN with its
// OIDC API so the session cookie is first-party at the IdP origin. Path resolved
// from cwd (`/workspace` in the dev image; configurable via IDP_WEB_BUILD_DIR).
const IDP_WEB_BUILD_DIR = process.env.IDP_WEB_BUILD_DIR ?? 'apps/auth-idp/web/build';
const SPA_FALLBACK_FILE = '404.html';

const readSpaFallback = (): string | null => {
  try {
    return readFileSync(join(process.cwd(), IDP_WEB_BUILD_DIR, SPA_FALLBACK_FILE), 'utf8');
  } catch {
    return null;
  }
};

/**
 * OAuth endpoint outcome audit event, shaped by `@sentropic/auth-hono`
 * (`oauthAudit`). Mirrored structurally here so this composition shell needs
 * no new dependency: only allowlisted protocol fields, never secrets.
 */
export interface IdpOAuthAuditEvent {
  time: string;
  endpoint: string;
  method: string;
  status: number;
  grant_type?: string;
  client_id?: string;
  error?: string;
  scopes: string[];
  unknown_scope_count?: number;
  refresh_issued: boolean;
  duration_ms: number;
}

/**
 * Default audit sink: one pino-style JSON line per OAuth outcome on stdout
 * (`{"level":30,...,"msg":"oauth_audit"}`), matching the API `http` log
 * shape. Platform access logs are off, so this is the per-request record for
 * token/authorize/revoke/introspect outcomes. Emits nothing but the
 * allowlisted event fields — no tokens, codes, secrets, headers or ids.
 */
export const writeIdpOAuthAuditLine = (event: IdpOAuthAuditEvent): void => {
  try {
    process.stdout.write(`${JSON.stringify({ level: 30, msg: 'oauth_audit', ...event })}\n`);
  } catch {
    // Auditing must never break authentication.
  }
};

/**
 * Build the standalone IdP Hono application.
 *
 * The mounted paths intentionally mirror the product API so that existing
 * discovery, `@sentropic/auth-hono` factories, and `@sentropic/auth-ui`
 * clients work unchanged against the IdP origin:
 *   - GET  /.well-known/openid-configuration
 *   - GET  /.well-known/jwks.json
 *   - *    /api/v1/auth/oauth/*        (authorize, token, userinfo, consent, revoke, introspect)
 *   - *    /api/v1/auth/{register,login,session,credentials,magic-link,email,device}/*
 *
 * Rate limiting: this app builds its OWN `new Hono()` and mounts the auth module
 * directly, so limiters declared only on the product app in `api/src/app.ts` are
 * NEVER applied here — a previous comment claimed otherwise and was wrong. Since
 * `auth.sent-tech.ca` is a PUBLIC host serving
 * `/api/v1/auth/{login,register,magic-link}/*` against the same `users` table,
 * that left it with unlimited brute-force exposure. The limiters now live in
 * `api/src/middleware/auth-rate-limiters.ts` and are applied by BOTH apps, so the
 * two surfaces cannot drift apart again.
 */
export const createIdpApp = (
  options: { remoteEvidence?: RemoteEvidenceRoutePorts; oauthAudit?: (event: IdpOAuthAuditEvent) => void } = {},
): Hono => {
  const app = new Hono();
  app.onError(remoteRevocationError);
  const assistants = createSentropicOAuthAssistants(env.OAUTH_ASSISTANTS, env.OAUTH_ASSISTANT_PRODUCTS_JSON,
    event => logger.info(event, 'oauth_assistant'));
  const allowedOrigins = parseAllowedOrigins(env.CORS_ALLOWED_ORIGINS);

  // Security headers: same posture as the product API. CORP/COEP stay off so
  // legitimate cross-origin RP requests (design-system origin -> IdP origin)
  // are not blocked; CORS below restricts credentials to allowed origins.
  //
  // The IdP now serves its OWN HTML + /_app assets (A0-bis). `upgrade-insecure-
  // requests` and HSTS are HTTPS-only hardening: over a plain-HTTP dev/test
  // origin `upgrade-insecure-requests` rewrites every subresource to https://
  // and breaks the served screens. So we emit BOTH only in production (the
  // public IdP at https://auth.sent-tech.ca stays fully hardened, unchanged).
  const isProduction = env.NODE_ENV === 'production';
  const contentSecurityPolicy = {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", "'unsafe-inline'"],
    connectSrc: ["'self'", 'https://*.sent-tech.ca'],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'https:'],
    fontSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    // The consent decision is a native-form POST whose server 302 lands on the RP's (cross-origin)
    // redirect_uri; form-action is enforced across that redirect, so 'self' alone would block it.
    // Allow HTTPS RP origins and HTTP loopback callbacks for native clients in every mode.
    // The OAuth server validates each redirect_uri against the client's registration.
    formAction: ["'self'", 'https:', 'http://localhost:*', 'http://127.0.0.1:*'],
    frameAncestors: ["'none'"],
    ...(isProduction ? { upgradeInsecureRequests: [] } : {}),
  };
  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy,
      ...(isProduction
        ? { strictTransportSecurity: 'max-age=31536000; includeSubDomains; preload' }
        : {}),
      crossOriginOpenerPolicy: 'same-origin',
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: false,
      xContentTypeOptions: 'nosniff',
      xFrameOptions: 'DENY',
      xXssProtection: '1; mode=block',
      referrerPolicy: 'strict-origin-when-cross-origin',
    }),
  );

  // Strict CORS with credentials, mirroring api/src/app.ts so RP browser flows
  // (exact origins) and discovery fetches behave identically at the IdP origin.
  app.use('*', async (c, next) => {
    const origin = c.req.header('Origin');
    const method = c.req.method;

    if (method === 'OPTIONS') {
      // The answer varies per Origin (and per requested headers, which are
      // echoed): caches must key on both. (Security fix 30/11, R3 finding 4.)
      c.header('Vary', 'Origin, Access-Control-Request-Headers');
      if (origin && isOriginAllowed(origin, allowedOrigins)) {
        const requestedHeaders = c.req.header('Access-Control-Request-Headers');
        const allowHeaders = requestedHeaders
          ? requestedHeaders
              .split(',')
              .map((h) => h.trim())
              .filter(Boolean)
              .join(',')
          : 'Content-Type,Authorization,X-App-Locale';
        c.header('Access-Control-Allow-Origin', origin);
        c.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        c.header('Access-Control-Allow-Headers', allowHeaders);
        c.header('Access-Control-Allow-Credentials', 'true');
        c.header('Access-Control-Max-Age', '86400');
      }
      return c.body(null, 204);
    }

    await next();

    // Vary: Origin whenever an Origin was presented (allowed or not), since
    // the ACAO answer differs per origin. (R3 finding 4.)
    if (origin) {
      const existing = c.res.headers.get('Vary');
      c.res.headers.set('Vary', existing && existing.includes('Origin') ? existing : existing ? `${existing}, Origin` : 'Origin');
      if (isOriginAllowed(origin, allowedOrigins)) {
        c.res.headers.set('Access-Control-Allow-Origin', origin);
        c.res.headers.set('Access-Control-Allow-Credentials', 'true');
      }
    }
  });

  // Registration has its own budget and does not use the shared sign-in counter.
  assistants.mountRegistration(app, '/api/v1/auth/oauth/register');

  // Reuse the EXISTING routers — no new auth code, no forked handlers.
  // Mounted BEFORE the static front so the API/discovery surface always wins.
  // Same limiters as the product API (shared module, not a copy) — this public
  // host had none at all before.
  applyAuthRateLimiters(app);
  app.use('/api/v1/auth/oauth/authorize', oauthWebResume);
  app.route('/api/v1/auth/session/remote-revocations', createRemoteRevocationRouter());
  app.route('/api/v1/auth/session/remote-action-evidence', createRemoteEvidenceRouter({
    role: 'auth-idp', ...(options.remoteEvidence ?? createRemoteIdpEvidencePorts()),
  }));

  app.route('/.well-known', createOAuthWellKnownProjection({
    compositionRoot: 'auth-idp',
    assistants,
    publicPath: '/api/v1/auth/oauth',
  }));
  const authPlugin = idpAuthPlugin();
  app.route('/api/v1/auth', createClusterMeshPlugin({
    runtime: clusterMeshAdapter.sessionControl!.runtime,
    namespaces: [
      createIdpSessionModule(),
      createOAuthNamespaceModule({
        compositionRoot: 'auth-idp',
        assistants,
        publicPath: '/api/v1/auth/oauth',
        // Per-request OAuth outcome audit: one JSON stdout line per
        // token/authorize/revoke/introspect outcome. On by default so a
        // failed token exchange leaves a record without platform access logs.
        oauthAudit: options.oauthAudit ?? writeIdpOAuthAuditLine,
      }),
      authPlugin.module,
    ],
    mounts: { '/session': '/', '/auth': authPlugin.mount },
  }));

  // Lightweight liveness/identity endpoint (kept off the SPA root path).
  app.get('/healthz', (c) =>
    c.json({ name: 'Sentropic IdP (PLACEHOLDER auth-idp)', phase: 'A0-bis', version: '0.0.0' }),
  );

  // Serve the built static front (login/register/magic-link/consent screens)
  // same-origin with the OIDC API. Hashed assets under /_app are immutable.
  app.use('/_app/*', serveStatic({ root: IDP_WEB_BUILD_DIR }));
  // Root-level assets from `web/static/` are NOT under /_app (they keep their plain names), so
  // each one needs its own route: anything not matched here falls through to the SPA fallback
  // below and is answered with `404.html`, i.e. HTML where the browser expects an image — which
  // renders as a broken-image placeholder rather than as a visible 404.
  //
  // That is what happened to the brand mark: `+layout.svelte:27` asks for /SENT-logo-squared.svg,
  // the file ships correctly in the build, and it was simply never routed. The bug was present in
  // every tier from the start, production included. `favicon.ico` had already hit it and was
  // patched file-by-file — the same trap, one file earlier.
  //
  // Kept file-by-file rather than serving the build root wholesale: a broad `serveStatic` here
  // would also start answering route paths with prerendered HTML instead of the SPA fallback, and
  // changing how the production auth screens resolve is not a change this fix should smuggle in.
  // `web/static/` holds exactly these two files today; a third one needs a line here too.
  app.use('/favicon.ico', serveStatic({ path: join(IDP_WEB_BUILD_DIR, 'favicon.ico') }));
  app.use(
    '/SENT-logo-squared.svg',
    serveStatic({ path: join(IDP_WEB_BUILD_DIR, 'SENT-logo-squared.svg') }),
  );

  // SPA fallback: any other GET (e.g. /auth/login, /auth/oauth/consent) returns
  // the static `404.html` entry so client-side routing can take over. API and
  // well-known routes are already matched above, so they never reach this.
  const spaFallback = readSpaFallback();
  app.get('*', (c) => {
    if (!spaFallback) {
      return c.json(
        { name: 'Sentropic IdP (PLACEHOLDER auth-idp)', phase: 'A0-bis', screens: 'not_built' },
        200,
      );
    }
    return c.html(spaFallback);
  });

  return app;
};
