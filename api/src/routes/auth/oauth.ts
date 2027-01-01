import { randomBytes, randomUUID } from 'node:crypto';

import {
  createOAuthHmacStateCodec,
  createOAuthAssistants,
  type OAuthAssistantOptions,
  type AuthHonoPorts,
} from '@sentropic/auth-hono';
import { z } from 'zod';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { env, requiresOAuthProductionSecrets } from '../../config/env';
import { DEVELOPMENT_SECRET_SEED, isProvisionedDeploymentSecret, resolveDeploymentSecret } from '../../config/deployment-secrets';
import { decideInviteAdmission } from '../../services/identity/cm-invite-admission';
import { db } from '../../db/client';
import { bindCmAppDatabase, withAppDatabaseMethods, type CmIdentityTransaction } from '../../services/identity/cm-transaction';
import { createConsentStoreAdapter } from '../../services/auth/consent-store-adapter';
import { createFederationAdapter } from '../../services/auth/federation-adapter';
import { createJwksAdapter } from '../../services/auth/jwks-adapter';
import { createOauthStateStoreAdapter } from '../../services/auth/oauth-state-adapter';
import { createOAuthRefreshAdapter } from '../../services/auth/oauth-refresh-adapter';
import { authHonoCookiePort } from '../../services/auth/session-adapter';
import { deriveDisplayNameFromEmail } from '../../utils/display-name';
import { numericCode } from '../../utils/numeric-code';
import { countCmUsersWithRole } from '../../services/identity/cm-users';
import { createCmOAuthTenantPort } from '../../services/identity/cm-oauth-tenancy';
import { cmAuthSessionService } from '../../services/identity/cm-session-facade';

/**
 * HS256 key for the session and verification tokens this host signs and verifies.
 *
 * A deployed runtime refuses a missing, EMPTY or public-seed `JWT_SECRET` (the secret bundle emits
 * `JWT_SECRET=""` when the source env file omits it, which must never become a zero-length HMAC key);
 * dev and test keep the development seed. Exported so both cases are measurable rather than asserted.
 */
export const resolveSessionTokenSecret = (): string =>
  resolveDeploymentSecret('JWT_SECRET', DEVELOPMENT_SECRET_SEED);

const unsupportedOAuthPort = async (): Promise<never> => {
  throw new Error('This AuthHono port is not used by the Sentropic OAuth host routes.');
};

let cachedPorts: AuthHonoPorts | null = null;

export const getSentropicOAuthPorts = (): AuthHonoPorts => {
  cachedPorts ??= createSentropicOAuthPorts();
  return cachedPorts;
};

export const resolveOAuthIssuer = (request?: Request): string => {
  if (env.OAUTH_ISSUER_URL) return trimTrailingSlash(env.OAUTH_ISSUER_URL);
  if (request) return trimTrailingSlash(resolveRequestOrigin(request));
  if (process.env.API_BASE_URL) return trimTrailingSlash(process.env.API_BASE_URL);
  return `http://localhost:${process.env.API_PORT ?? env.PORT}`;
};

export const resolveOAuthUiBaseUrl = (request?: Request): string => {
  if (process.env.UI_BASE_URL) return trimTrailingSlash(process.env.UI_BASE_URL);

  const localRedirectOrigin = request ? resolveLocalRedirectOrigin(request) : null;
  if (localRedirectOrigin) return localRedirectOrigin;

  if (env.AUTH_CALLBACK_BASE_URL) return trimTrailingSlash(env.AUTH_CALLBACK_BASE_URL);

  const corsUiOrigin = env.CORS_ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .find((origin) => origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'));

  return trimTrailingSlash(corsUiOrigin ?? 'http://localhost:5173');
};

export const createSentropicOAuthOptions = (request?: Request) => ({
  accessTokenTtlSeconds: env.OAUTH_ACCESS_TOKEN_TTL_SEC,
  refreshTokenTtlSeconds: env.OAUTH_REFRESH_TOKEN_TTL_SEC,
  authorizationCodeTtlSeconds: env.OAUTH_AUTHORIZATION_CODE_TTL_SEC,
  consentUrl: `${resolveOAuthUiBaseUrl(request)}/auth/oauth/consent`,
  dpopIatSkewSeconds: env.OAUTH_DPOP_IAT_SKEW_SEC,
  // 2-IdP: no separate exchange environment gate. The environment binding is carried by the
  // workload policy's exact subject/target audience entries (per-environment rows and
  // credentials, no wildcards), so the host passes no environment string here.
  exchangeEnvironment: null,
  idTokenTtlSeconds: env.OAUTH_ID_TOKEN_TTL_SEC,
  issuer: resolveOAuthIssuer(request),
  loginUrl: `${resolveOAuthUiBaseUrl(request)}/auth/login`,
  // BR-39r L4: invitation → device-enrollment deep link target (authorize routes here when a
  // `sentropic_invite_token` is present and there is no live session).
  registerUrl: `${resolveOAuthUiBaseUrl(request)}/auth/register`,
  ports: getSentropicOAuthPorts(),
  serviceAccessTokenTtlSeconds: env.OAUTH_SERVICE_ACCESS_TOKEN_TTL_SEC,
  // Two hours to create an account and sign in: as long as Pages keeps the page to open.
  signInTtlSeconds: 2 * 60 * 60,
  stateCodec: createSentropicOAuthStateCodec(),
});

const assistantProductsSchema = z.array(z.strictObject({
  name: z.string(), resource: z.string(), scopes: z.array(z.string()),
}));

export const createSentropicOAuthAssistants = (
  mode = env.OAUTH_ASSISTANTS,
  productsJson = env.OAUTH_ASSISTANT_PRODUCTS_JSON,
  log?: OAuthAssistantOptions['log'],
) => {
  const encoded = productsJson?.trim();
  let products: OAuthAssistantOptions['products'];
  try {
    products = encoded ? assistantProductsSchema.parse(JSON.parse(encoded)) : [];
  } catch {
    throw new Error('OAUTH_ASSISTANT_PRODUCTS_JSON must be an array of name, resource and scopes objects.');
  }
  return createOAuthAssistants({ mode: mode ?? 'open', products, registrationSecret: resolveOAuthStateSecret, log });
};

export const createSentropicOAuthStateCodec = () => createOAuthHmacStateCodec({ secret: resolveOAuthStateSecret() });

export const resolveOAuthServiceResource = (request?: Request): string =>
  env.OAUTH_SERVICE_RESOURCE_URI
    ? trimTrailingSlash(env.OAUTH_SERVICE_RESOURCE_URI)
    : resolveOAuthIssuer(request);

/**
 * Expected `iss` of the S2S (client_credentials) tokens accepted by the tenant-facing service guards
 * (github-app broker, artifact builder). OAUTH_ISSUER_URL cannot carry it: that key also sets this
 * api's own authorization-server issuer and the federation callback `redirect_uri`.
 */
export const resolveOAuthServiceIssuer = (request?: Request): string =>
  env.OAUTH_SERVICE_ISSUER_URL
    ? trimTrailingSlash(env.OAUTH_SERVICE_ISSUER_URL)
    : resolveOAuthIssuer(request);

const rootDb = db;
export const createSentropicOAuthHostPorts = (tx: CmIdentityTransaction, boundPorts: () => AuthHonoPorts): AuthHonoPorts =>
  createSentropicOAuthPorts(bindCmAppDatabase(tx), boundPorts, tx);
const createSentropicOAuthPorts = (source: NodePgDatabase = rootDb, boundPorts?: () => AuthHonoPorts,
  transaction?: CmIdentityTransaction): AuthHonoPorts => {
  const db = withAppDatabaseMethods(source);
  return ({
  oauthRefresh: createOAuthRefreshAdapter({
    database: db,
    portsForDatabase: (tx) => boundPorts ? boundPorts() : createSentropicOAuthPorts(tx),
    transactionBound: Boolean(boundPorts),
  }),
  accountPolicy: {
    canAuthenticate: unsupportedOAuthPort,
    deriveDisplayName: deriveDisplayNameFromEmail,
    normalizeEmail: (email) => email.trim().toLowerCase(),
    resolveSessionRole: unsupportedOAuthPort,
    roleForNewUser: async ({ email }) => {
      const normalizedEmail = email.trim().toLowerCase();
      if (env.ADMIN_EMAIL && normalizedEmail === env.ADMIN_EMAIL.toLowerCase()) {
        // Lot A4: admin count reads the CM account store (public.users is dropped).
        const count = await countCmUsersWithRole('admin_app');
        return count === 0 ? 'admin_app' : 'guest';
      }
      // Release A re-cut N21: an open invitation from an entitled inviter
      // approves as guest. Without a bound creation transaction the decision
      // cannot read: the unbound error propagates and the creation rolls back
      // (fail closed, never pool).
      if (await decideInviteAdmission({ email })) return 'guest';
      return 'editor';
    },
    statusForNewUser: async ({ email, now }) => {
      const normalizedEmail = email.trim().toLowerCase();
      if (env.ADMIN_EMAIL && normalizedEmail === env.ADMIN_EMAIL.toLowerCase()) {
        return { accountStatus: 'active', approvalDueAt: null };
      }
      const admission = await decideInviteAdmission({ email });
      if (admission) return { accountStatus: admission.accountStatus, approvalDueAt: admission.approvalDueAt };
      return {
        accountStatus: 'pending_admin_approval',
        approvalDueAt: new Date(now.getTime() + 48 * 60 * 60 * 1000),
      };
    },
  },
  auditLog: { record: unsupportedOAuthPort },
  challenges: {
    create: unsupportedOAuthPort,
    findValid: unsupportedOAuthPort,
    markUsed: unsupportedOAuthPort,
    purgeExpired: unsupportedOAuthPort,
  },
  clock: {
    addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000),
    now: () => new Date(),
  },
  // Consent persistence: lets the IdP skip the consent screen when a stored grant for the
  // exact (user, client) covers the requested scopes; re-consents on any uncovered scope.
  consentStore: createConsentStoreAdapter({ transaction }),
  cookies: authHonoCookiePort,
  credentials: {
    create: unsupportedOAuthPort,
    findByCredentialId: unsupportedOAuthPort,
    findById: unsupportedOAuthPort,
    listForUser: unsupportedOAuthPort,
    rename: unsupportedOAuthPort,
    revoke: unsupportedOAuthPort,
    updateCounter: unsupportedOAuthPort,
  },
  emailDelivery: {
    sendMagicLink: unsupportedOAuthPort,
    sendVerificationCode: unsupportedOAuthPort,
  },
  // BR-39e Lot 0: social/enterprise federation substrate (identities link table + one-time
  // server-side flow-state). Inert for the OAuth-server handlers; wired here so the (Lot 1)
  // federation router consumes the port through the same host ports bag.
  federation: createFederationAdapter({ database: db }),
  emailVerification: {
    countRecent: unsupportedOAuthPort,
    createCode: unsupportedOAuthPort,
    findLatestValidCode: unsupportedOAuthPort,
    markUsedWithVerificationToken: unsupportedOAuthPort,
    verifyToken: unsupportedOAuthPort,
  },
  jwks: createJwksAdapter({ database: db }),
  magicLinks: {
    create: unsupportedOAuthPort,
    findValidByTokenHash: unsupportedOAuthPort,
    markUsed: unsupportedOAuthPort,
  },
  oauthStateStore: createOauthStateStoreAdapter({ transaction }),
  // Cutover (P3): the S2S on-behalf-of (OBO) tenant selector is owned by the
  // cluster mesh (binding `serviceTenancy`, CM issuer over tx.stores). No app
  // selector survives here: the binding constructs ports.serviceTenant itself
  // and refuses a hostPorts.serviceTenant entry outright.
  tenant: createCmOAuthTenantPort(transaction),
  random: {
    bytes: (length) => new Uint8Array(randomBytes(length)),
    numericCode,
    token: (bytes) => randomBytes(bytes).toString('base64url'),
    uuid: randomUUID,
  },
  sessions: {
    // Revocation enters the CM facade; other identity operations require a transaction binding.
    create: unsupportedOAuthPort, findById: unsupportedOAuthPort,
    findByRefreshTokenHash: unsupportedOAuthPort, findByTokenHash: unsupportedOAuthPort,
    listForUser: unsupportedOAuthPort, revoke: cmAuthSessionService.revokeSession,
    revokeAllForUser: cmAuthSessionService.revokeAllSessions, touch: unsupportedOAuthPort, updateTokens: unsupportedOAuthPort,
  },
  tokens: {
    hashSecret: unsupportedOAuthPort, signSessionToken: unsupportedOAuthPort,
    signVerificationToken: unsupportedOAuthPort, verifySessionToken: unsupportedOAuthPort,
  },
  users: {
    count: unsupportedOAuthPort, create: unsupportedOAuthPort,
    findByEmail: unsupportedOAuthPort, findById: unsupportedOAuthPort, update: unsupportedOAuthPort,
  },
  });
};

/**
 * OAuth state sealing secret. `OAUTH_SIGNING_KEK` takes precedence over `JWT_SECRET` so that
 * provisioning `JWT_SECRET` (step 2 of the secret-separation remediation) cannot silently move state
 * sealing onto the signing key.
 *
 * `||`, not `??`: the secret bundle emits present-but-EMPTY keys (`--from-literal=VAR="$VAR"` yields
 * `VAR=""` when the source env file omits the variable). With `??` an empty `OAUTH_SIGNING_KEK` would
 * short-circuit both the fallback and the production guard, return `''`, and make the state codec throw
 * on every /authorize, /consent and /token request — a total OAuth outage where it previously worked.
 */
const resolveOAuthStateSecret = (): string => {
  const deployed = requiresOAuthProductionSecrets();
  const secret = deployed
    ? [env.OAUTH_SIGNING_KEK, env.JWT_SECRET].find(isProvisionedDeploymentSecret)
    : env.OAUTH_SIGNING_KEK || env.JWT_SECRET;
  if (!secret && deployed) {
    throw new Error('JWT_SECRET or OAUTH_SIGNING_KEK must be provisioned for OAuth state sealing in production.');
  }
  return secret || DEVELOPMENT_SECRET_SEED;
};

const resolveRequestOrigin = (request: Request): string => {
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  if (forwardedHost) {
    const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ?? 'https';
    return `${forwardedProto}://${forwardedHost}`;
  }

  const url = new URL(request.url);
  const host = request.headers.get('host');
  if (host) {
    return `${url.protocol}//${host}`;
  }
  return url.origin;
};

const resolveLocalRedirectOrigin = (request: Request): string | null => {
  const redirectUri = new URL(request.url).searchParams.get('redirect_uri');
  if (!redirectUri) return null;
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol !== 'http:') return null;
    if (!['localhost', '127.0.0.1'].includes(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
};

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/u, '');
