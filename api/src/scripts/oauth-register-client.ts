#!/usr/bin/env tsx
//
// BR-39 deploy (D7-a) — PROD-SAFE OIDC client registration.
//
// This is NOT the dev seed (`oauth-seed-clients.ts`), which bakes well-known
// dev-only secrets and localhost redirect URIs and MUST NEVER run in prod. This
// script registers ONE `oauth_clients` row, fully env-driven, with an idempotent
// upsert keyed on `client_id`. Re-running it is safe (it updates in place).
//
// Intended as a one-off post-deploy step (a kubectl Job or `npm run
// oauth:register-client`) run AGAINST the prod DB, after the IdP is deployed.
//
// Required env:
//   OAUTH_CLIENT_REDIRECT_URIS   comma-separated absolute https redirect URIs
//                                (e.g. https://design-system.sent-tech.ca/auth/oauth/callback,
//                                 or the claude.ai hosted callback
//                                 https://claude.ai/api/mcp/auth_callback for a non-DCR MCP client).
//                                A PUBLIC client (OAUTH_CLIENT_TOKEN_AUTH=none) may also register a
//                                loopback callback: a port-less loopback IP URI (RFC 8252 §7.3) or an
//                                exact fixed-port http://localhost:<port>/<path> or
//                                http://127.0.0.1:<port>/<path> URI (RFC 8252 §8.3).
//   OAUTH_CLIENT_SECRET          the STRONG, generated client secret (plaintext);
//                                only its sha256 hash is stored. The plaintext is
//                                NEVER persisted and must live in the RP's own
//                                prod secret store.
// Optional env (defaults target the A0 first client, `design-system`):
//   OAUTH_CLIENT_ID              default "design-system"
//   OAUTH_CLIENT_NAME            default "Sentropic Design System"
//   OAUTH_CLIENT_SCOPES          comma-separated; default "openid,profile,email"
//   OAUTH_CLIENT_RESOURCE_INDICATORS  comma-separated absolute https resource URIs
//                                (RFC 8707 allowlist → the `resource_indicators` column). Absent
//                                ⇒ '{}' (default-deny: no `resource` value permitted on the
//                                authorization_code flow ⇒ invalid_target). For an MCP client
//                                bound to a resource, e.g. https://immo.sent-tech.ca/mcp.
//   OAUTH_CLIENT_TOKEN_AUTH      'client_secret_basic' (default, confidential) or 'none' (public
//                                client + PKCE, NO secret — e.g. a claude.ai MCP connector using
//                                Advanced-settings custom credentials). In 'none' mode
//                                OAUTH_CLIENT_SECRET is neither required nor stored.
//   OAUTH_CLIENT_PRESET          'sentropic-mcp': defaults for the claude.ai connector client of the Sentropic MCP
//                                resource server (public, PKCE, refresh, claude.ai + claude.com callbacks,
//                                three MCP scopes + offline_access). Requires OAUTH_CLIENT_RESOURCE_INDICATORS
//                                (the MCP_RESOURCE_URI of the target environment); any other OAUTH_CLIENT_*
//                                variable overrides the preset.
//                                'h2a-cli': the owner-delegated h2a CLI (public, PKCE, refresh, RFC 8252
//                                port-less loopback redirect http://127.0.0.1/callback, MCP + artifact scopes +
//                                offline_access). Requires OAUTH_CLIENT_RESOURCE_INDICATORS and
//                                OAUTH_CLIENT_ALLOWED_USER_IDS (the owner sub: no service principal).
//                                The CLI5 row carries three indicators (product API, generic MCP, per-app
//                                pages MCP): preprod
//                                `https://preprod.sentropic.sent-tech.ca/api/v1,https://preprod.sentropic.sent-tech.ca/api/v1/mcp,https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages`;
//                                prod the same triple on the prod origins. `allowed_user_ids` stays the
//                                owner allowlist — the CLI5 scopes widen the surface, never the subjects.
//                                'remote': the Remote Control browser site (SPEC_EVOL_REMOTE_FASTLANE §5.5
//                                IdP registration matrix). Confidential, authorization code only, exact tier
//                                callback https://[preprod.]remote.sent-tech.ca/auth/callback, passkey-fresh
//                                ACR, exactly one allowed subject, magic-link off, tenant `sentropic`.
//                                Requires OAUTH_CLIENT_REDIRECT_URIS, OAUTH_CLIENT_SECRET and
//                                OAUTH_CLIENT_ALLOWED_USER_IDS; the preset's policy fields are not overridable
//                                to weaker values (fail-closed).
//   OAUTH_CLIENT_REQUIRED_ACR    optional minimum ACR: 'urn:sentropic:loa:passkey-fresh'
//                                (passkey/2FA enforced at authorize) or empty (no policy, default).
//   OAUTH_CLIENT_ALLOWED_USER_IDS optional comma-separated user ids (subject allowlist,
//                                e.g. the owner sub); empty (default) = no restriction.
//   OAUTH_CLIENT_MODE            'disable' switches THIS client off in place (no migration, no
//                                row delete): redirect URIs, scopes, resource indicators and grant
//                                types are emptied, the subject allowlist is set to the reserved
//                                `__oauth_client_disabled__` sentinel (matches no user), outstanding
//                                authorization codes are deleted, every refresh-token family of the
//                                client is revoked (reason 'client_disabled', tombstoning its
//                                still-valid access tokens) and any remaining access-token metadata
//                                of the client is tombstoned in `revoked_tokens`. Only
//                                OAUTH_CLIENT_ID is required. Re-running the normal registration
//                                (without this mode, same env file as first registration) restores
//                                the fields; revoked refresh families stay revoked. Stateless
//                                access tokens already issued keep verifying at resource servers
//                                until their `exp` (at most OAUTH_ACCESS_TOKEN_TTL_SEC, default
//                                3600s) because resource servers check signature/audience/expiry,
//                                not this row. Any other non-empty value is refused.
//   OAUTH_CLIENT_TENANT_ID       optional tenant binding written to `oauth_clients.tenant_id`
//                                (a `tenants.id`). Empty (default) = keep the column default on insert and
//                                PRESERVE the stored value on rotation, like the other policy fields. A
//                                reserved site/mesh name (WET-2.2 clause 1: `remote`, `pages`,
//                                `remote-prod`, `remote-preprod`, …) or an unknown tenant (no
//                                `tenants` row) is refused. The key is never written as an explicit
//                                NULL: on insert the column default applies, on rotation the stored
//                                value is kept. Under a preset (e.g. `remote`) an explicitly empty
//                                value falls back to the preset default (`sentropic`).
//
// Free auth (sub + email): no tenant, no claim set. authorization_code + PKCE,
// client_secret_basic — matching the dev seed's `design-system` shape.

import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { REMOTE_CLIENT_ID } from './remote-client-id';
import { eq, sql } from 'drizzle-orm';

import { db, pool } from '../db/client';
import { createOAuthRefreshAdapter } from '../services/auth/oauth-refresh-adapter';
import { bindCmAppDatabase, describeCmTransactionFailure, runCmIdentityWrite } from '../services/identity/cm-transaction';
import { auditRemote, noRevocations, policies, remoteHash } from './remote-audit';
import { authorizationCodes, oauthClients, oauthRefreshTokens } from '../db/schema';
import { H2A_CLI_CLIENT_ID, SENTROPIC_MCP_CLIENT_ID } from '../services/mcp/client-policy';

const hashSecret = (secret: string): string => createHash('sha256').update(secret).digest('hex');

const parseList = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const requireEnv = (source: NodeJS.ProcessEnv, name: string): string => {
  const value = source[name];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required env ${name}`);
  }
  return value.trim();
};

/** Reserved subject written by the disable mode; no real user id ever equals it. */
export const OAUTH_CLIENT_DISABLED_SUBJECT = '__oauth_client_disabled__';

export const PASSKEY_FRESH_ACR = 'urn:sentropic:loa:passkey-fresh';
export const BEARER_ACR = 'urn:sentropic:loa:bearer';

/** The Remote Control browser site (SPEC_EVOL_REMOTE_FASTLANE §5.5: client id = ID-token audience). */
export { REMOTE_CLIENT_ID };

/**
 * Site (mesh/environment) names that are NEVER a tenant id (WET-2.2 clause 1: the shared tenant of the
 * Remote and Pages sites is `sentropic`). Mirrors `RESERVED_NON_TENANT_NAMES` of
 * `@sentropic/cluster-mesh` remote assembly; a client bound to one of them would fail the preprod
 * client policy (`NOT EXISTS (SELECT FROM tenants WHERE id = …)`).
 */
export const RESERVED_NON_TENANT_NAMES: ReadonlySet<string> = new Set([
  'remote', 'pages', 'remote-prod', 'remote-preprod', 'pages-prod', 'pages-preprod',
]);

/**
 * Tenants that exist in the `tenants` table (the seeded platform tenant `sentropic`, migrations
 * 0031/0038). The preprod client policy (`client-policy.sql`) refuses an `oauth_clients.tenant_id`
 * with no matching row (`NOT EXISTS (SELECT FROM tenants WHERE id = …)`), so the registration
 * script refuses unknown tenants here instead of writing a row the sync would reject.
 */
const KNOWN_TENANT_IDS: ReadonlySet<string> = new Set(['sentropic']);

/** The only Remote callback accepted per tier (§5.5 registration matrix: one callback, no sibling path). */
const REMOTE_REDIRECT_URI_PATTERN = /^https:\/\/(?:preprod\.)?remote\.sent-tech\.ca\/auth\/callback$/;

export interface OAuthClientRegistrationValues {
  allowedScopes: string[];
  allowedUserIds: string[];
  clientId: string;
  clientSecretHash: string | null;
  createdAt: Date;
  dpopBoundAccessTokens: boolean;
  grantTypes: string[];
  id: string;
  magicLinkSignIn: boolean | null;
  name: string;
  redirectUris: string[];
  requirePkce: boolean;
  requireTenant: boolean | null;
  requiredAcr: string | null;
  resourceIndicators: string[];
  responseTypes: string[];
  /** `oauth_clients.tenant_id`; null = omitted ⇒ keep the column default / the stored value. */
  tenantId: string | null;
  tokenEndpointAuthMethod: string;
  updatedAt: Date;
}

/**
 * Pure, side-effect-free builder: parse the env into the `oauth_clients` row values, applying the
 * prod-safe guards. Kept separate from `main()` (the DB upsert) so it is unit-testable without a
 * database. Every returned array/field is validated here.
 */
export const SENTROPIC_MCP_PRESET: Readonly<Record<string, string>> = Object.freeze({
  OAUTH_CLIENT_ID: SENTROPIC_MCP_CLIENT_ID,
  OAUTH_CLIENT_NAME: 'Sentropic MCP (claude.ai)',
  OAUTH_CLIENT_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback',
  OAUTH_CLIENT_TOKEN_AUTH: 'none',
  OAUTH_CLIENT_GRANT_TYPES: 'authorization_code,refresh_token',
  OAUTH_CLIENT_SCOPES: 'mcp:discover,mcp:resources:read,mcp:tools:invoke,offline_access',
});

export const H2A_CLI_PRESET: Readonly<Record<string, string>> = Object.freeze({
  OAUTH_CLIENT_ID: H2A_CLI_CLIENT_ID,
  OAUTH_CLIENT_NAME: 'h2a CLI (owner-delegated)',
  OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1/callback',
  OAUTH_CLIENT_TOKEN_AUTH: 'none',
  OAUTH_CLIENT_GRANT_TYPES: 'authorization_code,refresh_token',
  OAUTH_CLIENT_SCOPES: 'openid,offline_access,mcp:discover,mcp:resources:read,mcp:tools:invoke,' +
    'immo:artifacts:read,immo:artifacts:write,pages:artifacts:read,pages:artifacts:write,' +
    'product:read,git:live:read,git:live:write,memory:read,remote:read,pages:read',
});

/**
 * SPEC_EVOL_REMOTE_FASTLANE §5.5 registration matrix, tier-independent part: the tier selects only
 * the redirected host (`OAUTH_CLIENT_REDIRECT_URIS`) and the exactly-one subject
 * (`OAUTH_CLIENT_ALLOWED_USER_IDS`), both operator-supplied. Clause 1: the tenant is the shared
 * `sentropic`, never the site name `remote`.
 */
export const REMOTE_CLIENT_PRESET: Readonly<Record<string, string>> = Object.freeze({
  OAUTH_CLIENT_ID: REMOTE_CLIENT_ID,
  OAUTH_CLIENT_NAME: 'Sentropic Remote Control',
  OAUTH_CLIENT_TOKEN_AUTH: 'client_secret_basic',
  OAUTH_CLIENT_GRANT_TYPES: 'authorization_code',
  OAUTH_CLIENT_SCOPES: 'openid,profile,email',
  OAUTH_CLIENT_REQUIRED_ACR: PASSKEY_FRESH_ACR,
  OAUTH_CLIENT_REQUIRE_TENANT: 'true',
  OAUTH_CLIENT_TENANT_ID: 'sentropic',
  OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'false',
});

const PRESETS: Readonly<Record<string, { values: Readonly<Record<string, string>>; required: readonly string[] }>> = {
  [SENTROPIC_MCP_CLIENT_ID]: { values: SENTROPIC_MCP_PRESET, required: ['OAUTH_CLIENT_RESOURCE_INDICATORS'] },
  [H2A_CLI_CLIENT_ID]: {
    values: H2A_CLI_PRESET, required: ['OAUTH_CLIENT_RESOURCE_INDICATORS', 'OAUTH_CLIENT_ALLOWED_USER_IDS'],
  },
  [REMOTE_CLIENT_ID]: {
    values: REMOTE_CLIENT_PRESET,
    required: ['OAUTH_CLIENT_REDIRECT_URIS', 'OAUTH_CLIENT_SECRET', 'OAUTH_CLIENT_ALLOWED_USER_IDS'],
  },
};

const applyPreset = (source: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const name = (source.OAUTH_CLIENT_PRESET ?? '').trim();
  if (!name) return source;
  const preset = Object.hasOwn(PRESETS, name) ? PRESETS[name] : undefined;
  if (!preset) throw new Error(`Unknown OAUTH_CLIENT_PRESET '${name}'.`);
  const missing = preset.required.filter((key) => !source[key]?.trim());
  if (missing.length > 0) throw new Error(`OAUTH_CLIENT_PRESET '${name}' requires ${missing.join(', ')}.`);
  // Fail-closed merge: an explicitly EMPTY value never clears a preset default (the preset's
  // policy keys are non-clearable). For `remote`, an empty OAUTH_CLIENT_TENANT_ID therefore
  // re-asserts 'sentropic' instead of producing a NULL tenant on a new row.
  return {
    ...preset.values,
    ...Object.fromEntries(
      Object.entries(source).filter(([key, v]) => v !== undefined && !(v.trim() === '' && Object.hasOwn(preset.values, key))),
    ),
  };
};

/** RFC 8252 §7.3 native-app redirect: loopback IP literal, plain http, NO port (any port at request time). */
const isPortlessLoopbackRedirectUri = (uri: string): boolean =>
  /^http:\/\/(?:127\.0\.0\.1|\[::1\])\/[^#]*$/u.test(uri);

/**
 * RFC 8252 §8.3 fixed-port loopback redirect for a PUBLIC native client: exactly
 * `http://localhost:<port>/<path>` — plain http, exact host `localhost` (no credentials, never
 * `localhost.evil.com`), explicit port in 1024-65535, non-empty path, no query, no fragment.
 * Strict by design: any other localhost shape stays refused.
 */
const isFixedPortLocalhostRedirectUri = (uri: string): boolean => {
  const match = /^http:\/\/localhost:([1-9]\d{0,4})(\/[^?#]*)?$/u.exec(uri);
  if (!match) return false;
  const port = Number(match[1]);
  return port >= 1024 && port <= 65535 && (match[2] ?? '').length > 1;
};

/**
 * RFC 8252 §8.3 fixed-port loopback redirect for a PUBLIC native client, on the literal IPv4
 * loopback address only: exactly `http://127.0.0.1:<port>/<path>` — plain http, exact host
 * `127.0.0.1` (never `127.0.0.1.evil.com`, never `localhost`, never `[::1]`), explicit port in
 * 1024-65535, non-empty path, no query, no fragment, no credentials.
 */
const isFixedPortLoopbackRedirectUri = (uri: string): boolean => {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(\/[^?#]*)?$/u.exec(uri);
  if (!match) return false;
  const port = Number(match[1]);
  return port >= 1024 && port <= 65535 && (match[2] ?? '').length > 1;
};

export const buildOAuthClientRegistration = (
  rawSource: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): OAuthClientRegistrationValues => {
  const source = applyPreset(rawSource);
  const clientId = (source.OAUTH_CLIENT_ID ?? 'design-system').trim();
  const name = (source.OAUTH_CLIENT_NAME ?? 'Sentropic Design System').trim();

  // token_endpoint_auth_method: 'client_secret_basic' (confidential, default) or 'none' (public
  // client + PKCE, no secret — e.g. a claude.ai MCP connector via Advanced-settings custom creds).
  const tokenEndpointAuthMethod = (source.OAUTH_CLIENT_TOKEN_AUTH ?? 'client_secret_basic').trim();
  if (tokenEndpointAuthMethod !== 'client_secret_basic' && tokenEndpointAuthMethod !== 'none') {
    throw new Error(
      `Unsupported OAUTH_CLIENT_TOKEN_AUTH '${tokenEndpointAuthMethod}'. ` +
        "Use 'client_secret_basic' (confidential) or 'none' (public + PKCE).",
    );
  }
  const isPublicClient = tokenEndpointAuthMethod === 'none';

  const redirectUris = parseList(requireEnv(source, 'OAUTH_CLIENT_REDIRECT_URIS'));
  if (redirectUris.length === 0) {
    throw new Error('OAUTH_CLIENT_REDIRECT_URIS must contain at least one redirect URI');
  }
  // Guard against accidentally registering dev/localhost URIs in prod. The only exceptions are a
  // PUBLIC native client's loopback callbacks (RFC 8252): a port-less loopback IP URI (§7.3), or an
  // exact fixed-port `http://localhost:<port>/<path>` or `http://127.0.0.1:<port>/<path>` URI
  // (§8.3) — never a dev URI with a port on any other host, and never for a confidential client.
  const insecure = redirectUris.filter(
    (uri) =>
      !(isPublicClient && (
        isPortlessLoopbackRedirectUri(uri) ||
        isFixedPortLocalhostRedirectUri(uri) ||
        isFixedPortLoopbackRedirectUri(uri)
      )) &&
      (!uri.startsWith('https://') || /localhost|127\.0\.0\.1|\[::1\]/.test(uri)),
  );
  if (insecure.length > 0) {
    throw new Error(
      `Refusing to register insecure/localhost redirect URIs: ${insecure.join(', ')}. ` +
        'Use absolute https:// URIs (a public client may also use a loopback callback: a port-less ' +
        'loopback IP URI, or an exact fixed-port http://localhost:<port>/<path> or ' +
        'http://127.0.0.1:<port>/<path> URI, RFC 8252).',
    );
  }

  // Public clients carry NO secret (PKCE is the proof); confidential clients require a strong one,
  // stored only as its sha256 hash (plaintext never persisted).
  let clientSecretHash: string | null = null;
  if (!isPublicClient) {
    const clientSecret = requireEnv(source, 'OAUTH_CLIENT_SECRET');
    // Reject the well-known dev secret pattern to avoid registering a weak secret.
    if (/dev-only/i.test(clientSecret)) {
      throw new Error('Refusing a dev-only client secret. Provide a strong, generated secret.');
    }
    clientSecretHash = hashSecret(clientSecret);
  }

  const scopes = parseList(source.OAUTH_CLIENT_SCOPES ?? 'openid,profile,email');
  const grantTypes = parseList(source.OAUTH_CLIENT_GRANT_TYPES ?? 'authorization_code');
  if (!grantTypes.includes('authorization_code') ||
      grantTypes.some((grant) => !['authorization_code', 'refresh_token'].includes(grant))) {
    throw new Error('OAUTH_CLIENT_GRANT_TYPES must contain authorization_code and optionally refresh_token.');
  }

  // RFC 8707 resource-indicator allowlist. Absent ⇒ [] (default-deny). Each entry must be an
  // absolute https URI (the token audience a client may request on the authorization_code flow).
  const resourceIndicators = parseList(source.OAUTH_CLIENT_RESOURCE_INDICATORS ?? '');
  const invalidResources = resourceIndicators.filter((uri) => !isAbsoluteHttpsUri(uri));
  if (invalidResources.length > 0) {
    throw new Error(
      `Refusing invalid resource indicators: ${invalidResources.join(', ')}. ` +
        'Use absolute https:// resource URIs only.',
    );
  }

  const requiredAcr = parseRequiredAcr(source.OAUTH_CLIENT_REQUIRED_ACR);
  const allowedUserIds = parseList(source.OAUTH_CLIENT_ALLOWED_USER_IDS ?? '');
  const requireTenant = parseOptionalBoolean(source.OAUTH_CLIENT_REQUIRE_TENANT, 'OAUTH_CLIENT_REQUIRE_TENANT');
  const magicLinkSignIn = parseOptionalBoolean(
    source.OAUTH_CLIENT_MAGIC_LINK_SIGN_IN,
    'OAUTH_CLIENT_MAGIC_LINK_SIGN_IN',
  );
  const tenantId = parseTenantId(source.OAUTH_CLIENT_TENANT_ID);

  const values: OAuthClientRegistrationValues = {
    allowedScopes: scopes,
    allowedUserIds,
    clientId,
    clientSecretHash,
    createdAt: now,
    dpopBoundAccessTokens: false,
    grantTypes: [...new Set(grantTypes)],
    id: `client-${clientId}`,
    magicLinkSignIn,
    name,
    redirectUris,
    requirePkce: true,
    requireTenant,
    requiredAcr,
    resourceIndicators,
    responseTypes: ['code'],
    tenantId,
    tokenEndpointAuthMethod,
    updatedAt: now,
  };

  if (isPreset(source, REMOTE_CLIENT_ID)) enforceRemotePresetPolicy(values);
  return values;
};

const isPreset = (source: NodeJS.ProcessEnv, name: string): boolean =>
  (source.OAUTH_CLIENT_PRESET ?? '').trim() === name;

/**
 * SPEC_EVOL_REMOTE_FASTLANE §5.5 matrix, enforced on the produced values so that no override of a
 * preset key can weaken the Remote client: one exact tier callback, one subject, passkey-fresh,
 * confidential + authorization code only, magic-link off, tenant-bound to `sentropic`.
 */
const enforceRemotePresetPolicy = (values: OAuthClientRegistrationValues): void => {
  const refused = (message: string): never => {
    throw new Error(`OAUTH_CLIENT_PRESET '${REMOTE_CLIENT_ID}' ${message}.`);
  };
  if (values.clientId !== REMOTE_CLIENT_ID) refused('requires OAUTH_CLIENT_ID remote');
  if (values.redirectUris.length !== 1 || !REMOTE_REDIRECT_URI_PATTERN.test(values.redirectUris[0] ?? '')) {
    refused(
      `requires exactly one redirect URI matching 'https://[preprod.]remote.sent-tech.ca/auth/callback' ` +
        `(got ${values.redirectUris.join(', ') || '(none)'})`,
    );
  }
  if (values.allowedUserIds.length !== 1) {
    refused(`requires exactly one subject in OAUTH_CLIENT_ALLOWED_USER_IDS (got ${values.allowedUserIds.length})`);
  }
  if (values.requiredAcr !== PASSKEY_FRESH_ACR) {
    refused(`requires OAUTH_CLIENT_REQUIRED_ACR '${PASSKEY_FRESH_ACR}' (the only accepted value)`);
  }
  if (values.tokenEndpointAuthMethod !== 'client_secret_basic') {
    refused("requires OAUTH_CLIENT_TOKEN_AUTH 'client_secret_basic'");
  }
  if (values.grantTypes.length !== 1 || values.grantTypes[0] !== 'authorization_code') {
    refused('requires OAUTH_CLIENT_GRANT_TYPES to be authorization_code only (no refresh_token)');
  }
  if (values.magicLinkSignIn !== false) {
    refused("requires OAUTH_CLIENT_MAGIC_LINK_SIGN_IN 'false'");
  }
  if (values.requireTenant !== true) {
    refused("requires OAUTH_CLIENT_REQUIRE_TENANT 'true'");
  }
  // The binding is non-clearable: `applyPreset` re-asserts 'sentropic' when the variable is
  // omitted or explicitly emptied, so a new row can never get a NULL tenant (rule 4). Any other
  // explicit value is refused; reserved site/mesh names already threw in `parseTenantId`.
  if (values.tenantId !== 'sentropic') {
    refused("requires OAUTH_CLIENT_TENANT_ID 'sentropic' (WET-2.2 clause 1: never the site name)");
  }
};

/**
 * Tenant-optionality (0022): an omitted `OAUTH_CLIENT_REQUIRE_TENANT` (null) preserves the stored
 * value on rotation, like the F5 policy fields; an explicit 'true'/'false' replaces it. New
 * clients (no stored row) default to tenant-bound (true), matching the column default.
 */
const parseOptionalBoolean = (value: string | undefined, name: string): boolean | null => {
  const normalized = (value ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(
    `Unsupported ${name} '${value}'. Use 'true', 'false', or leave empty (keep stored policy).`,
  );
};

const parseRequiredAcr = (value: string | undefined): string | null => {
  const normalized = (value ?? '').trim();
  if (!normalized) return null;
  if (normalized !== PASSKEY_FRESH_ACR && normalized !== BEARER_ACR) {
    throw new Error(
      `Unsupported OAUTH_CLIENT_REQUIRED_ACR '${normalized}'. ` +
        `Use '${PASSKEY_FRESH_ACR}' (passkey/2FA) or leave empty (no policy).`,
    );
  }
  return normalized;
};

/**
 * Tenant binding (WET-2.2 clause 1): an omitted `OAUTH_CLIENT_TENANT_ID` (null) preserves the stored
 * `oauth_clients.tenant_id` on rotation and keeps the column default on insert. A reserved site/mesh
 * name is refused: `remote` is the site, `sentropic` is its shared tenant. An unknown tenant (no
 * `tenants` row) is refused as well: the preprod client policy rejects it.
 */
const parseTenantId = (value: string | undefined): string | null => {
  const normalized = (value ?? '').trim();
  if (!normalized) return null;
  if (RESERVED_NON_TENANT_NAMES.has(normalized.toLowerCase())) {
    throw new Error(
      `Refusing OAUTH_CLIENT_TENANT_ID '${normalized}': a reserved site/mesh name is not a tenant. ` +
        "Use 'sentropic' (WET-2.2 clause 1).",
    );
  }
  if (!KNOWN_TENANT_IDS.has(normalized)) {
    throw new Error(
      `Refusing OAUTH_CLIENT_TENANT_ID '${normalized}': unknown tenant ` +
        `(known: ${[...KNOWN_TENANT_IDS].join(', ')}). ` +
        'The IdP client policy refuses a tenant_id with no row in `tenants`.',
    );
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(normalized)) {
    throw new Error(
      `Unsupported OAUTH_CLIENT_TENANT_ID '${normalized}'. Use lowercase letters, digits, '.', '_' or '-'.`,
    );
  }
  return normalized;
};

const isAbsoluteHttpsUri = (value: string): boolean => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

export interface OAuthClientStoredPolicy {
  grantTypes?: string[];
  allowedUserIds: string[];
  requiredAcr: string | null;
  /** `oauth_clients.tenant_id`; omitted/null = the incoming value is not a tenant statement. */
  tenantId?: string | null;
}

/**
 * F5: rotation must never silently strip a client's 2FA policy. An omitted
 * `OAUTH_CLIENT_REQUIRED_ACR` (null) or an empty `OAUTH_CLIENT_ALLOWED_USER_IDS`
 * preserves the stored values; an explicit non-empty value replaces them. New
 * clients (no stored row) take the incoming values as-is. The tenant binding
 * follows the same rule (A1): a rotation that omits `OAUTH_CLIENT_TENANT_ID`
 * keeps the stored tenant instead of resetting the row to the column default.
 */
export const resolvePolicyUpdate = (
  existing: OAuthClientStoredPolicy | null,
  incoming: OAuthClientStoredPolicy
): OAuthClientStoredPolicy => {
  if (!existing) return incoming;
  const tenantId = incoming.tenantId ?? existing.tenantId;
  // A stored allowlist of exactly the disable sentinel is the switch-off marker, not an
  // operator allowlist: a normal re-registration must restore the empty (unrestricted) list.
  const storedAllowedUserIds = existing.allowedUserIds.length === 1
    && existing.allowedUserIds[0] === OAUTH_CLIENT_DISABLED_SUBJECT ? [] : existing.allowedUserIds;
  return {
    ...(incoming.grantTypes || existing.grantTypes
      ? { grantTypes: incoming.grantTypes ?? existing.grantTypes } : {}),
    allowedUserIds: incoming.allowedUserIds.length > 0 ? incoming.allowedUserIds : storedAllowedUserIds,
    requiredAcr: incoming.requiredAcr ?? existing.requiredAcr,
    ...(tenantId ? { tenantId } : {}),
  };
};

/**
 * F1: drizzle applies a column DEFAULT only for `undefined` — an explicit `null` is written as
 * SQL NULL. Never write a NULL `tenant_id`: on a new row with no tenant, omit the key so the
 * insert keeps the column default ('sentropic'); on rotation, keep the stored value. An explicit
 * incoming value always wins.
 */
export const resolveTenantWrite = (
  stored: string | null | undefined,
  incoming: string | null | undefined,
): { tenantId?: string } => {
  const tenantId = incoming ?? stored ?? null;
  return tenantId ? { tenantId } : {};
};

async function upsertClient(database: typeof db, values: OAuthClientRegistrationValues, source: NodeJS.ProcessEnv) {
  const [stored] = await database
    .select({
      grantTypes: oauthClients.grantTypes,
      allowedUserIds: oauthClients.allowedUserIds,
      requiredAcr: oauthClients.requiredAcr,
      requireTenant: oauthClients.requireTenant,
      magicLinkSignIn: oauthClients.magicLinkSignIn,
      tenantId: oauthClients.tenantId,
    })
    .from(oauthClients)
    .where(eq(oauthClients.clientId, values.clientId))
    .limit(1);

  // F5: never wipe policy on rotation when the operator omits the env vars.
  const policy = resolvePolicyUpdate(
    stored ? { ...stored, allowedUserIds: stored.allowedUserIds ?? [], requiredAcr: stored.requiredAcr ?? null } : null,
    { allowedUserIds: values.allowedUserIds, requiredAcr: values.requiredAcr, tenantId: values.tenantId,
      ...(source.OAUTH_CLIENT_GRANT_TYPES !== undefined || source.OAUTH_CLIENT_PRESET !== undefined ? { grantTypes: values.grantTypes } : {}) }
  );
  // Omission preserves the stored tenant-optionality and magic-link policy; new clients default to tenant-bound and magic-link off.
  const requireTenant = values.requireTenant ?? stored?.requireTenant ?? true;
  const magicLinkSignIn = values.magicLinkSignIn ?? stored?.magicLinkSignIn ?? false;
  // F1: never write an explicit NULL tenant_id — when there is nothing to write, the key is left
  // `undefined`: the insert keeps the column default and the update keeps the stored value.
  const tenantWrite = resolveTenantWrite(stored?.tenantId, policy.tenantId ?? values.tenantId);

  await database
    .insert(oauthClients)
    .values({ ...values, requireTenant, magicLinkSignIn, allowedUserIds: policy.allowedUserIds,
      requiredAcr: policy.requiredAcr, tenantId: tenantWrite.tenantId })
    .onConflictDoUpdate({
      set: {
        allowedScopes: values.allowedScopes,
        allowedUserIds: policy.allowedUserIds,
        clientSecretHash: values.clientSecretHash,
        dpopBoundAccessTokens: values.dpopBoundAccessTokens,
        grantTypes: policy.grantTypes ?? values.grantTypes,
        magicLinkSignIn,
        name: values.name,
        redirectUris: values.redirectUris,
        requirePkce: values.requirePkce,
        requireTenant,
        requiredAcr: policy.requiredAcr,
        resourceIndicators: values.resourceIndicators,
        responseTypes: values.responseTypes,
        tenantId: tenantWrite.tenantId,
        tokenEndpointAuthMethod: values.tokenEndpointAuthMethod,
        updatedAt: values.updatedAt,
      },
      target: oauthClients.clientId,
    });

  const [row] = await database
    .select({
      allowedUserIds: oauthClients.allowedUserIds,
      clientId: oauthClients.clientId,
      magicLinkSignIn: oauthClients.magicLinkSignIn,
      name: oauthClients.name,
      redirectUris: oauthClients.redirectUris,
      requiredAcr: oauthClients.requiredAcr,
      resourceIndicators: oauthClients.resourceIndicators,
    })
    .from(oauthClients)
    .where(eq(oauthClients.clientId, values.clientId))
    .limit(1);

  return { row, policy, tenantWrite, magicLinkSignIn, values };
}

/**
 * Switch-off mode (`OAUTH_CLIENT_MODE=disable`): ONE client off, in place, no migration.
 * Empties every allowlist the authorize/token/refresh handlers consult (redirect URIs refuse
 * any authorize before scope/resource checks; empty scopes refuse every scope; empty resource
 * indicators refuse every resource; empty grant types make the client refresh-ineligible),
 * pins the subject allowlist to the reserved sentinel (refuses authorize, login-resume and
 * consent decisions for every real subject, including sealed continuations issued before the
 * switch-off), deletes outstanding authorization codes, revokes every refresh family of the
 * client through the refresh adapter (tombstoning its still-valid access tokens), and
 * tombstones any remaining access-token metadata of the client. Idempotent: re-running it on
 * an already-disabled client revokes nothing new. Other clients are untouched (every write is
 * keyed on this `client_id`).
 */
export async function disableOAuthClient(source: NodeJS.ProcessEnv = process.env) {
  const clientId = (source.OAUTH_CLIENT_ID ?? '').trim();
  if (!clientId) throw new Error('Missing required env OAUTH_CLIENT_ID');
  const now = new Date();
  let revokedFamilies = 0;
  await db.transaction(async (tx) => {
    const [stored] = await tx.select({ clientId: oauthClients.clientId })
      .from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1);
    if (!stored) throw new Error(`Unknown OAuth client '${clientId}'`);
    await tx.update(oauthClients).set({
      allowedScopes: [], allowedUserIds: [OAUTH_CLIENT_DISABLED_SUBJECT], grantTypes: [],
      redirectUris: [], resourceIndicators: [], updatedAt: now,
    }).where(eq(oauthClients.clientId, clientId));
    await tx.delete(authorizationCodes).where(eq(authorizationCodes.clientId, clientId));
    const families = await tx.select({ familyId: oauthRefreshTokens.familyId })
      .from(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, clientId))
      .groupBy(oauthRefreshTokens.familyId);
    const refresh = createOAuthRefreshAdapter({ database: tx as unknown as typeof db });
    for (const { familyId } of families) {
      await refresh.revokeFamily(familyId, 'client_disabled', now);
      revokedFamilies += 1;
    }
    // Access tokens minted by the plain authorization_code flow carry no refresh family;
    // tombstone every still-valid token row of this client (userInfo/introspection then
    // answer inactive at once; stateless resource servers still honour `exp`).
    await tx.execute(sql`INSERT INTO public.revoked_tokens (jti, client_id, user_id, tenant_id, expires_at, revoked_at)
      SELECT jti, client_id, user_id, tenant_id, expires_at, ${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'
      FROM public.oauth_tokens WHERE client_id = ${clientId} AND expires_at > ${now.toISOString()}::timestamptz
      ON CONFLICT (jti) DO NOTHING`);
  });
  return { clientId, revokedFamilies };
}

const resolveClientMode = (source: NodeJS.ProcessEnv): string => {
  const mode = (source.OAUTH_CLIENT_MODE ?? '').trim();
  if (mode !== '' && mode !== 'disable') {
    throw new Error(`Unsupported OAUTH_CLIENT_MODE '${mode}'. Use 'disable' or leave empty.`);
  }
  return mode;
};

export async function registerOAuthClient(source: NodeJS.ProcessEnv = process.env) {
  if (resolveClientMode(source) === 'disable') return disableOAuthClient(source);
  const values = buildOAuthClientRegistration(source);
  if (values.clientId !== REMOTE_CLIENT_ID) return upsertClient(db, values, source);
  return runCmIdentityWrite(async tx => {
    const policyBefore = remoteHash(await policies(tx));
    const result = await upsertClient(bindCmAppDatabase(tx), values, source);
    const policyAfter = remoteHash(await policies(tx));
    if (!policyAfter) throw new Error('Missing Remote policy after registration');
    await auditRemote(tx, 'enabled', { actorId: 'oauth-register-client', policyBefore, policyAfter }, noRevocations);
    return result;
  }, { exclusive: true });
}

const main = async (): Promise<void> => {
  if (resolveClientMode(process.env) === 'disable') {
    const disabled = await disableOAuthClient();
    console.log(`Disabled OAuth client: ${disabled.clientId} (${disabled.revokedFamilies} refresh families revoked)`);
    return;
  }
  const { row, policy, tenantWrite, magicLinkSignIn, values } = await registerOAuthClient();
  console.log(`Registered OAuth client: ${row?.clientId ?? values.clientId} (${row?.name ?? values.name})`);
  console.log(`  redirect URIs: ${(row?.redirectUris ?? values.redirectUris).join(', ')}`);
  console.log(`  resource indicators: ${(row?.resourceIndicators ?? values.resourceIndicators).join(', ') || '(none)'}`);
  console.log(`  required ACR: ${row?.requiredAcr ?? policy.requiredAcr ?? '(no policy)'}`);
  console.log(`  tenant: ${tenantWrite.tenantId ?? '(column default)'}`);
  console.log(`  allowed user IDs: ${(row?.allowedUserIds ?? policy.allowedUserIds).join(', ') || '(no restriction)'}`);
  console.log(`  magic-link sign-in: ${row?.magicLinkSignIn ?? magicLinkSignIn}`);
  console.log('  client secret was hashed (sha256); plaintext NOT stored.');
};

// Only run the DB upsert when executed directly (kubectl Job / `npm run oauth:register-client`).
// Importing this module (e.g. from a unit test of `buildOAuthClientRegistration`) is side-effect-free.
const entrypoint = process.argv[1];
const invokedDirectly = entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href;

if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    const remote = isPreset(process.env, REMOTE_CLIENT_ID) || process.env.OAUTH_CLIENT_ID?.trim() === REMOTE_CLIENT_ID;
    console.error('Failed to register OAuth client:', remote ? describeCmTransactionFailure(error) : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
