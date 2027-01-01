import { remoteMounts } from '../ports/remote.ts';

type Environment = Readonly<Record<string, string | undefined>>;

const secretReferenceKeys = [
  'REMOTE_OIDC_CLIENT_SECRET_REF',
  'REMOTE_SESSION_KEY_REF',
  'REMOTE_REFRESH_NONCE_KEY_REF',
  'REMOTE_DB_URL_REF',
  'REMOTE_AUDIT_APPEND_URL_REF',
  'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
  'REMOTE_AUDIT_DB_URL_REF',
  'REMOTE_PINNED_NODE_PUBLIC_KEY_REF',
] as const;

const optionalSecretReferenceKeys = [
  'REMOTE_PREVIOUS_SESSION_KEY_REF',
] as const;

const configKeys = new Set([
  'REMOTE_CLUSTER_PROFILE',
  'REMOTE_PUBLIC_ORIGIN',
  'REMOTE_MESH_ID',
  'REMOTE_TENANT_ID',
  'REMOTE_OWNER_USER_ID',
  'REMOTE_PINNED_NODE_ID',
  'REMOTE_V1_EXPIRES_AT',
  'REMOTE_OIDC_ISSUER',
  'REMOTE_OIDC_CLIENT_ID',
  'REMOTE_OIDC_REDIRECT_URI',
  'REMOTE_WORKSTATION_CLIENT_ID',
  'REMOTE_MAX_ENROLMENT_AGE_DAYS',
  'REMOTE_ENROLMENT_USAGES_ENABLED',
  'REMOTE_MAX_STEP_UP_PROOF_AGE',
  'REMOTE_EDGE_CLIENT_IP_MODE',
  'REMOTE_TRUNK_LINK_QUERY',
  'REMOTE_AUDIT_BACKEND',
  'REMOTE_AUTH_ALLOWED_USER_IDS',
  'REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS',
  'REMOTE_UTC_ERROR_BOUND_MS',
  ...secretReferenceKeys,
  ...optionalSecretReferenceKeys,
]);

/**
 * Only the active backend's audit references and the rotation-only previous
 * session key are optional. The five other references are always required
 * and always populated below.
 */
const auditSecretReferenceKeys = [
  'REMOTE_AUDIT_APPEND_URL_REF',
  'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
  'REMOTE_AUDIT_DB_URL_REF',
] as const;

type SecretReferences = Readonly<
  Required<Record<Exclude<(typeof secretReferenceKeys)[number], (typeof auditSecretReferenceKeys)[number]>, string>>
  & Partial<Record<
    (typeof auditSecretReferenceKeys)[number] | (typeof optionalSecretReferenceKeys)[number],
    string
  >>
>;

/** The deployment uses PostgreSQL; the code supports both append transports. */
export type AuditBackend = 'postgres' | 'http';

/**
 * Every credential is read from its own file under the mounted credentials
 * directory. The file is named by the env key (the projected Secret item
 * `path`), not by the `*_REF` value, which is the Secret name and may be
 * shared across several credentials (see `credentialPath`).
 */
export const credentialDirectory = '/run/remote/credentials';

export interface RemoteAuthorityBinding {
  readonly serviceId: 'remote';
  readonly meshId: string;
  readonly endpoint: string;
}

interface AuditBindingBase {
  /** Absolute path of the file holding the credential (projected item `path`). */
  readonly credentialPath: string;
}

export interface AuditPostgresBinding extends AuditBindingBase {
  readonly backend: 'postgres';
  /** File holding the DSN of the append-only writer role. */
  readonly credentialRef: 'REMOTE_AUDIT_DB_URL_REF';
}

export interface AuditHttpBinding extends AuditBindingBase {
  readonly backend: 'http';
  readonly endpointRef: 'REMOTE_AUDIT_APPEND_URL_REF';
  readonly endpointPath: string;
  readonly credentialRef: 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF';
}

export type AuditBinding = AuditPostgresBinding | AuditHttpBinding;

export type RemoteEnrolmentUsage = 'sessions.observe' | 'sessions.operate';

export interface RemoteConfig extends RemoteAuthorityBinding {
  readonly profile: 'production' | 'enterprise' | 'qualification';
  readonly tenantId: string;
  readonly publicOrigin: string;
  readonly oidcIssuer: string;
  readonly oidcClientId: string;
  readonly oidcRedirectUri: string;
  /** Public OAuth client of the workstations. Without it the site publishes no workstation profile. */
  readonly workstationClientId?: string;
  readonly ownerUserId: string;
  readonly pinnedNodeId: string;
  readonly v1ExpiresAt?: string;
  /** Infinity when the site has no end. */
  readonly v1ExpiresAtMs: number;
  readonly maxEnrolmentAgeDays: number;
  readonly enrolmentUsagesEnabled: readonly RemoteEnrolmentUsage[];
  readonly maxStepUpProofAge: number;
  readonly edgeClientIpMode: 'unavailable';
  /**
   * `REMOTE_TRUNK_LINK_QUERY`: `on` (default) offers the workstation's link
   * question in the trunk hello; `off` keeps the legacy handshake. Read at boot.
   */
  readonly trunkLinkQuery: boolean;
  readonly audit: AuditBinding;
  readonly secretRefs: SecretReferences;
  /**
   * Server-lot site-login wiring: the login allowlist (always containing
   * the owner) and the accepted step-up `returnTo` paths (always containing
   * the done page). Defaults mirror the server branch composition root.
   */
  readonly authAllowedUserIds: readonly string[];
  readonly authAllowedStepUpReturnPaths: readonly string[];
  /**
   * Operator-verified UTC error bound in milliseconds. Unset here means the
   * platform has not confirmed a synchronization source yet: the server
   * branch composition root refuses to boot without a bound in 1..250, so
   * the deploy fails closed until the platform provides one per tier.
   */
  readonly utcErrorBoundMs: number | undefined;
}

const secretReferenceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/** Only the active backend's references are required; see `readAuditBinding`. */
const auditBackendKeys = new Set<string>(auditSecretReferenceKeys);

function invalid(key: string, reason: string): never {
  throw new Error('Invalid Remote configuration: ' + key + ' ' + reason);
}

function required(env: Environment, key: string): string {
  const value = env[key];
  if (!value || /[\s\x00-\x1f\x7f]/u.test(value)) {
    invalid(key, 'must be nonempty and contain no whitespace or control characters');
  }
  return value;
}

function httpsUrl(value: string, key: string): URL {
  const url = URL.parse(value);
  if (!value.startsWith('https://') || /[\\?#]/u.test(value) ||
      !url || url.username || url.password ||
      (value !== url.href && value + '/' !== url.href)) {
    invalid(key, 'must be a canonical HTTPS URL without credentials, query, or fragment');
  }
  return url;
}

/**
 * The audit backend is required and has no default: an absent or unknown value
 * fails closed at startup rather than falling back to a weaker trail. Only the
 * refs of the selected backend are read, so the inactive backend's refs cannot
 * fail an otherwise valid startup.
 */
function readAuditBinding(env: Environment): AuditBinding {
  const backend = required(env, 'REMOTE_AUDIT_BACKEND');
  if (backend === 'postgres') {
    return Object.freeze({
      backend: 'postgres',
      credentialRef: 'REMOTE_AUDIT_DB_URL_REF',
      credentialPath: credentialPath(env, 'REMOTE_AUDIT_DB_URL_REF'),
    });
  }
  if (backend === 'http') {
    return Object.freeze({
      backend: 'http',
      endpointRef: 'REMOTE_AUDIT_APPEND_URL_REF',
      endpointPath: credentialPath(env, 'REMOTE_AUDIT_APPEND_URL_REF'),
      credentialRef: 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
      credentialPath: credentialPath(env, 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF'),
    });
  }
  invalid('REMOTE_AUDIT_BACKEND', 'must be postgres or http');
}

/** A reference name resolves to one file under the credentials directory. */
function requiredName(env: Environment, key: (typeof secretReferenceKeys)[number]): string {
  const name = required(env, key);
  if (!secretReferenceName.test(name)) {
    invalid(key, 'must be a lowercase secret reference name');
  }
  return name;
}

/**
 * The file a reference points at is named by the env key (strip `_REF`),
 * matching the projected Secret item `path` in the manifests. The `*_REF`
 * value is the Secret name: several credentials may share one Secret, so the
 * file name must never be the value. The two HTTP paths are therefore
 * distinct (`REMOTE_AUDIT_APPEND_URL` vs `REMOTE_AUDIT_APPEND_CREDENTIAL`)
 * even when both references name the same Secret.
 */
function credentialPath(env: Environment, key: (typeof secretReferenceKeys)[number]): string {
  requiredName(env, key);
  return credentialFile(key);
}

/** The canonical projected file of one `*_REF` key. */
export function credentialFile(
  key: (typeof secretReferenceKeys)[number] | (typeof optionalSecretReferenceKeys)[number],
): string {
  return credentialDirectory + '/' + key.slice(0, -'_REF'.length);
}

const allowedEnrolmentUsages = new Set<string>(['sessions.observe', 'sessions.operate']);

function readEnrolmentUsagesEnabled(env: Environment): readonly RemoteEnrolmentUsage[] {
  const items = readCsvList(env, 'REMOTE_ENROLMENT_USAGES_ENABLED') ?? ['sessions.observe', 'sessions.operate'];
  const unique = new Set(items);
  if (unique.size !== items.length || !unique.has('sessions.observe') ||
      items.some((item) => !allowedEnrolmentUsages.has(item))) {
    invalid('REMOTE_ENROLMENT_USAGES_ENABLED', 'must include sessions.observe and list unique values from sessions.observe,sessions.operate');
  }
  return Object.freeze([...items] as RemoteEnrolmentUsage[]);
}

/**
 * The workstation client of a site. A Sentropic sign-in service takes its clients from a configuration that
 * names them remote-workstation, with an optional suffix. Another issuer chooses any printable ASCII identifier.
 */
export function isWorkstationClientId(value: unknown, issuer: unknown): value is string {
  const host = typeof issuer === 'string' ? URL.parse(issuer)?.hostname ?? '' : '';
  return typeof value === 'string' && (/(?:^|\.)sent-tech\.ca$/u.test(host)
    ? /^remote-workstation(-[a-z0-9]{1,32})?$/u : /^[\x21-\x7e]{1,256}$/u).test(value);
}

const clusterIdentifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** Monday Option A compensation: the v1 deadline never exceeds 14 days. */
const maxTimeboxMs = 14 * 86_400_000;

const pinnedNodeId = /^[A-Za-z0-9._-]{1,36}$/u;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const uuidSubject = /^[0-9A-Za-z][0-9A-Za-z._:@-]{0,63}$/u;

/**
 * Option B: a step-up proof is accepted for a bounded window. The table
 * `remote.step_up_jti` records each consumed proof until it expires.
 */
function readMaxStepUpProofAge(env: Environment): number {
  const age = env.REMOTE_MAX_STEP_UP_PROOF_AGE ?? '300';
  const seconds = Number(age);
  if (!/^[0-9]+$/u.test(age) || seconds < 60 || seconds > 600) {
    invalid('REMOTE_MAX_STEP_UP_PROOF_AGE', 'must be a whole number of seconds from 60 to 600');
  }
  return seconds;
}

/**
 * The step-up ceremony done page. Server-owned: the server branch owns the
 * ceremony entry point and requires the allowlist to contain this path.
 */
const stepUpDonePath = '/auth/step-up/done';

function readCsvList(env: Environment, key: string): string[] | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const items = raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  if (items.length === 0 || items.some((item) => /[\s\x00-\x1f\x7f]/u.test(item))) {
    invalid(key, 'must be a nonempty comma-separated list without whitespace');
  }
  return items;
}

/**
 * Server-lot site-login allowlists. Both are optional and default to the
 * server branch values (the owner alone; the done page alone), but when
 * staged they must still contain the owner and the done page.
 */
function readSiteLoginAllowlists(env: Environment, ownerUserId: string): {
  allowedUserIds: readonly string[];
  allowedStepUpReturnPaths: readonly string[];
} {
  const allowedUserIds = readCsvList(env, 'REMOTE_AUTH_ALLOWED_USER_IDS') ?? [ownerUserId];
  if (!allowedUserIds.includes(ownerUserId)) {
    invalid('REMOTE_AUTH_ALLOWED_USER_IDS', 'must include REMOTE_OWNER_USER_ID');
  }
  const allowedStepUpReturnPaths =
    readCsvList(env, 'REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS') ?? [stepUpDonePath];
  for (const path of allowedStepUpReturnPaths) {
    if (!path.startsWith('/')) invalid('REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS', 'must be exact pathnames');
  }
  if (!allowedStepUpReturnPaths.includes(stepUpDonePath)) {
    invalid('REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS', 'must include ' + stepUpDonePath);
  }
  return {
    allowedUserIds: Object.freeze([...allowedUserIds]),
    allowedStepUpReturnPaths: Object.freeze([...allowedStepUpReturnPaths]),
  };
}

/**
 * Operator-verified UTC error bound in whole milliseconds, 1..250. Absent
 * until the platform confirms a synchronization source per tier; the
 * server branch refuses to boot without it, so absence fails closed.
 */
function readUtcErrorBoundMs(env: Environment): number | undefined {
  const raw = env.REMOTE_UTC_ERROR_BOUND_MS;
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/u.test(raw)) {
    invalid('REMOTE_UTC_ERROR_BOUND_MS', 'must be a whole number of milliseconds from 1 to 250');
  }
  const boundMs = Number(raw);
  if (!Number.isSafeInteger(boundMs) || boundMs < 1 || boundMs > 250) {
    invalid('REMOTE_UTC_ERROR_BOUND_MS', 'must be a whole number of milliseconds from 1 to 250');
  }
  return boundMs;
}

/**
 * The single owner allowlist and the pinned node the lot is scoped to. Both are
 * configuration, never credentials: the public key itself stays a secret file.
 */
function readMondayScope(env: Environment): { ownerUserId: string; pinnedNodeId: string } {
  const owner = required(env, 'REMOTE_OWNER_USER_ID');
  if (!uuidSubject.test(owner)) {
    invalid('REMOTE_OWNER_USER_ID', 'must be a subject identifier');
  }
  const node = required(env, 'REMOTE_PINNED_NODE_ID');
  if (!pinnedNodeId.test(node)) {
    invalid('REMOTE_PINNED_NODE_ID', 'must be 1 to 36 ASCII letters, digits, dots, dashes or underscores');
  }
  return { ownerUserId: owner, pinnedNodeId: node };
}

/**
 * The end of the site is read once, at startup. Without the variable the site
 * has no end. An empty, malformed, already-passed or too-distant value refuses
 * to boot rather than extending the timebox at runtime.
 */
function readV1Timebox(env: Environment, now: number): { v1ExpiresAt?: string; v1ExpiresAtMs: number } {
  if (env.REMOTE_V1_EXPIRES_AT === undefined) return { v1ExpiresAtMs: Infinity };
  const value = required(env, 'REMOTE_V1_EXPIRES_AT');
  const expiresAt = utcTimestamp.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(expiresAt)) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be a UTC ISO-8601 timestamp');
  }
  const remaining = expiresAt - now;
  if (remaining <= 0 || remaining > maxTimeboxMs) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be in the future and at most 14 days ahead');
  }
  return { v1ExpiresAt: value, v1ExpiresAtMs: expiresAt };
}

export interface StartupOptions {
  /** Injectable only for tests; production reads the system clock. */
  readonly now?: number;
}

export function readRemoteConfig(env: Environment, options: StartupOptions = {}): RemoteConfig {
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined &&
        (key === 'TRUSTED_PROXY_CIDRS' || (key.startsWith('REMOTE_') && !configKeys.has(key)))) {
      invalid(key, 'is unsupported');
    }
  }

  const profile = required(env, 'REMOTE_CLUSTER_PROFILE');
  if (profile !== 'production' && profile !== 'enterprise' && profile !== 'qualification') {
    invalid('REMOTE_CLUSTER_PROFILE', 'must be production, enterprise or qualification');
  }
  const meshId = required(env, 'REMOTE_MESH_ID');
  const tenantId = required(env, 'REMOTE_TENANT_ID');
  if (!clusterIdentifier.test(meshId)) invalid('REMOTE_MESH_ID', 'must be a cluster identifier');
  if (!clusterIdentifier.test(tenantId)) invalid('REMOTE_TENANT_ID', 'must be a tenant identifier');
  const publicOrigin = required(env, 'REMOTE_PUBLIC_ORIGIN');
  const origin = httpsUrl(publicOrigin, 'REMOTE_PUBLIC_ORIGIN');
  if (origin.origin !== publicOrigin) invalid('REMOTE_PUBLIC_ORIGIN', 'must be a bare HTTPS origin');
  const preprod = /(?:^|[._-])preprod(?:[._-]|$)/iu;
  if (profile !== 'qualification' && (preprod.test(meshId) || preprod.test(origin.hostname))) {
    invalid('REMOTE_CLUSTER_PROFILE', 'preproduction requires explicit qualification');
  }

  const oidcIssuer = required(env, 'REMOTE_OIDC_ISSUER');
  const issuer = httpsUrl(oidcIssuer, 'REMOTE_OIDC_ISSUER');
  if (profile !== 'qualification' && preprod.test(issuer.hostname)) {
    invalid('REMOTE_CLUSTER_PROFILE', 'preproduction issuer requires explicit qualification');
  }
  const oidcRedirectUri = required(env, 'REMOTE_OIDC_REDIRECT_URI');
  const redirect = httpsUrl(oidcRedirectUri, 'REMOTE_OIDC_REDIRECT_URI');
  if (redirect.href !== oidcRedirectUri || redirect.origin !== publicOrigin ||
      !redirect.pathname.startsWith(remoteMounts.siteLogin.path + '/') ||
      redirect.pathname === remoteMounts.siteLogin.stepUp.path) {
    invalid('REMOTE_OIDC_REDIRECT_URI', 'must identify a canonical callback under the tier login mount');
  }

  const oidcClientId = required(env, 'REMOTE_OIDC_CLIENT_ID');
  const workstation = env.REMOTE_WORKSTATION_CLIENT_ID;
  if (workstation !== undefined && (!isWorkstationClientId(workstation, oidcIssuer) || workstation === oidcClientId)) {
    invalid('REMOTE_WORKSTATION_CLIENT_ID', 'must be remote-workstation with an optional -suffix, or for another issuer 1 to 256 printable ASCII characters, and differ from REMOTE_OIDC_CLIENT_ID');
  }

  const age = env.REMOTE_MAX_ENROLMENT_AGE_DAYS ?? '90';
  const maxEnrolmentAgeDays = Number(age);
  if (!/^[0-9]+$/u.test(age) || maxEnrolmentAgeDays < 7 || maxEnrolmentAgeDays > 365) {
    invalid('REMOTE_MAX_ENROLMENT_AGE_DAYS', 'must be a whole number from 7 to 365');
  }
  const edgeClientIpMode = env.REMOTE_EDGE_CLIENT_IP_MODE ?? 'unavailable';
  if (edgeClientIpMode !== 'unavailable') {
    invalid('REMOTE_EDGE_CLIENT_IP_MODE', 'must be unavailable');
  }

  const linkQuery = env.REMOTE_TRUNK_LINK_QUERY ?? 'on';
  if (linkQuery !== 'on' && linkQuery !== 'off') {
    invalid('REMOTE_TRUNK_LINK_QUERY', 'must be on or off');
  }

  const audit = readAuditBinding(env);

  // Monday v1 scope: one tenant, one owner, one pinned node and a bounded
  // deadline, all validated before any credential reference is resolved.
  const { ownerUserId, pinnedNodeId: pinnedNode } = readMondayScope(env);
  const { v1ExpiresAt, v1ExpiresAtMs } = readV1Timebox(env, options.now ?? Date.now());
  const maxStepUpProofAge = readMaxStepUpProofAge(env);
  const enrolmentUsagesEnabled = readEnrolmentUsagesEnabled(env);

  const ownKeys = audit.backend === 'postgres'
    ? new Set<string>(['REMOTE_AUDIT_DB_URL_REF'])
    : new Set<string>(['REMOTE_AUDIT_APPEND_URL_REF', 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF']);
  const secretRefs: Record<string, string> = {};
  for (const key of secretReferenceKeys) {
    if (auditBackendKeys.has(key) && !ownKeys.has(key)) {
      // The inactive backend's refs are optional and enter no binding.
      const ignored = env[key];
      if (ignored !== undefined && !secretReferenceName.test(ignored)) {
        invalid(key, 'must be a lowercase secret reference name when supplied');
      }
      continue;
    }
    secretRefs[key] = requiredName(env, key);
  }
  // Optional reference not bound directly by readAuditBinding: the previous
  // session key (rotation only).
  for (const key of optionalSecretReferenceKeys) {
    const value = env[key];
    if (value !== undefined) {
      if (!secretReferenceName.test(value)) {
        invalid(key, 'must be a lowercase secret reference name when supplied');
      }
      secretRefs[key] = value;
    }
  }

  // Server-lot site-login wiring and verified clock bound.
  const { allowedUserIds, allowedStepUpReturnPaths } = readSiteLoginAllowlists(env, ownerUserId);
  const utcErrorBoundMs = readUtcErrorBoundMs(env);

  return Object.freeze({
    serviceId: 'remote',
    profile,
    meshId,
    endpoint: 'wss://' + new URL(publicOrigin).host + remoteMounts.trunk,
    tenantId,
    publicOrigin,
    oidcIssuer,
    oidcClientId,
    oidcRedirectUri,
    ...(workstation !== undefined && { workstationClientId: workstation }),
    ownerUserId,
    pinnedNodeId: pinnedNode,
    ...(v1ExpiresAt !== undefined && { v1ExpiresAt }),
    v1ExpiresAtMs,
    maxEnrolmentAgeDays,
    enrolmentUsagesEnabled,
    maxStepUpProofAge,
    edgeClientIpMode,
    trunkLinkQuery: linkQuery === 'on',
    audit,
    secretRefs: Object.freeze(secretRefs) as SecretReferences,
    authAllowedUserIds: allowedUserIds,
    authAllowedStepUpReturnPaths: allowedStepUpReturnPaths,
    utcErrorBoundMs,
  });
}
