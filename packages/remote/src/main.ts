import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildSiteLoginPolicy, createLiveAuth } from './auth/site-login-live.ts';
import type { LiveAuth } from './auth/site-login-live.ts';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { parseAccept } from 'hono/utils/accept';
import { createStubStepUpCeremonyBackend } from './auth/auth-hono-adapter.ts';
import type { StepUpCeremonyBackend } from './auth/auth-hono-adapter.ts';
import { BrokerAudit } from './audit/broker.ts';
import type { BrokerReceipt } from './audit/broker.ts';
import { AuditHttpSink } from './audit/http-sink.ts';
import { AuditPgSink } from './audit/pg-sink.ts';
import { createAuditReconciler } from './audit/reconciler.ts';
import type { AuditReconciler } from './audit/reconciler.ts';
import type { BrokerClock } from './broker/protocol.ts';
import type { WorkspaceVerifier } from './broker/broker.ts';
import { systemClock } from './broker/protocol.ts';
import { credentialFile, readRemoteConfig } from './config/startup.ts';
import { verifyClientProfileBytes, type VerifiedClientProfile } from './config/client-profile.ts';
import type { RemoteConfig } from './config/startup.ts';
import { createRemoteHealth } from './health/probes.ts';
import type { ControlPlaneStatus } from './health/probes.ts';
import type { AuditSinkPort, StepUpGatePort } from './ports/remote.ts';
import { createBrokerGeneration } from './server/broker-generation.ts';
import type { BrokerGeneration, BrokerGenerationPool } from './server/broker-generation.ts';
import { mountControlRoutes, stepUpDonePath } from './server/control-routes.ts';
import { PgControlStateStore } from './server/control-state-store.ts';
import type { ControlStateStore } from './server/control-state-store.ts';
import { createRemoteMeshHost, healthPort as defaultHealthPort, publicPort as defaultPublicPort } from './server/mesh-host.ts';
import type { RemoteMeshHost } from './server/mesh-host.ts';
import { createLinuxQualifiedClock } from './server/qualified-clock.ts';
import type { QualifiedClockPort } from './server/qualified-clock.ts';
import { createRemoteServer } from './server/remote.ts';
import { createSiteLoginAdapter } from './server/site-login-adapter.ts';
import type { KillWireResult, SiteLoginAdapter, SiteLoginBackend } from './server/site-login-adapter.ts';
import {
  createStepUpGate,
  createUnavailableStepUpProofSource,
  PgStepUpJtiStore,
} from './server/step-up.ts';
import type { StepUpJtiStore, StepUpProofSource } from './server/step-up.ts';
import type { ConsumedStepUpJtiRecord } from './ports/remote.ts';
import { mountEnrollment, approvalPath } from './server/enrollment-routes.ts';
import { createEnrollmentStore } from './server/enrollment-store.ts';
import { createTrunkAdapter } from './server/trunk-v1.ts';
import type { TrunkAdapter } from './server/trunk-v1.ts';
import { createApiTokenSource, createApiWorkspaceVerifier } from './server/workspace-verifier.ts';

type Environment = Readonly<Record<string, string | undefined>>;

const maxTimeboxMs = 14 * 24 * 60 * 60 * 1000;
const pruneIntervalMs = 15 * 60 * 1000;
const shutdownTimeoutMs = 15_000;
const isoUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const secretRefPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const cookieNamePattern = /^__Host-[A-Za-z0-9_-]+$/u;

// Composition-root keys the merged base parser does not know: they are stripped
// before invoking it. The tenant-scope keys (tenant, owner, pinned node, v1
// deadline, pinned-node public key ref, previous session key, auth allowlists, UTC
// bound) are first-class in the merged base parser, which requires and validates
// them; the scope reader re-validates them first, before invoking it, so
// this scope's own messages are the ones thrown.
const compositionKeys = new Set([
  'REMOTE_ENROLMENT_REF',
  'REMOTE_COOKIE_NAME',
  'REMOTE_PUBLIC_PORT',
  'REMOTE_HEALTH_PORT',
  'REMOTE_UI_DIST_DIR',
  'REMOTE_CLIENT_PROFILE_PATH',
  'REMOTE_API_BASE_URL',
  'REMOTE_API_CLIENT_ID',
  'REMOTE_API_CLIENT_SECRET_REF',
  'REMOTE_API_ISSUER_URL',
  'REMOTE_API_RESOURCE_URI',
  'REMOTE_API_TOKEN_ENDPOINT',
  'REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY',
]);

const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

export interface MondayAuthConfig {
  /** OIDC client secret reference (required secret reference, read at composition). */
  readonly clientSecretRef: string;
  /** Session-key reference: file holds base64 of 32 AES-256-GCM bytes. */
  readonly sessionKeyRef: string;
  /** Previous session key reference for one rotation window (optional). */
  readonly previousSessionKeyRef?: string;
  /** Non-empty; always contains the owner. Defaults to the owner alone. */
  readonly allowedUserIds: readonly string[];
  /** Exact pathnames accepted as step-up `returnTo`; always contains the done page. */
  readonly allowedStepUpReturnPaths: readonly string[];
}

export interface MondayServerConfig {
  readonly base: RemoteConfig;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly nodeId: string;
  readonly enrollmentRef: string;
  readonly publicKeyRef: string;
  readonly publicKeyPath: string;
  readonly publicKey: KeyObject;
  readonly v1ExpiresAtMs: number;
  readonly cookieName: string;
  readonly publicPort: number;
  readonly healthPort: number;
  readonly uiDistDir: string;
  readonly clientProfilePath?: string;
  readonly apiBaseUrl?: string;
  readonly apiClientId?: string;
  readonly apiClientSecretRef?: string;
  readonly apiIssuerUrl?: string;
  readonly apiResourceUri?: string;
  readonly apiTokenEndpoint?: string;
  readonly apiAllowUnauthenticatedVerify?: boolean;
  /** BLOCKER-5: allowlist and secret references for the live auth-hono policy. */
  readonly auth: MondayAuthConfig;
  /** BLOCKER-6: operator-verified UTC error bound, ms, within [1, 250]. */
  readonly utcErrorBoundMs: number;
}

export interface ReadMondayConfigOptions {
  readonly readCredential?: (path: string) => string;
  readonly now?: () => number;
}

function invalid(key: string, reason: string): never {
  throw new Error('Invalid Remote Monday configuration: ' + key + ' ' + reason);
}

function requiredValue(env: Environment, key: string): string {
  const value = env[key];
  if (!value || /[\s\x00-\x1f\x7f]/u.test(value)) {
    invalid(key, 'must be nonempty and contain no whitespace or control characters');
  }
  return value;
}

function parsePort(env: Environment, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/u.test(raw)) invalid(key, 'must be a valid TCP port');
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) invalid(key, 'must be between 0 and 65535');
  return port;
}

function readSecretFile(path: string, reader: (file: string) => string): string {
  return reader(path).trim();
}

/** MAJOR-3: the whole kill (persistence + `bye` wait) answers within 2 s. */
export const killDeadlineMs = 1_900;

export async function withKillDeadline(
  kill: Promise<{ ackedByWorkstation: boolean }>,
  deadlineMs: number,
  log: (message: string) => void,
  getAck?: () => { ackedByWorkstation: boolean },
): Promise<{ ackedByWorkstation: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      kill,
      new Promise<{ ackedByWorkstation: boolean }>((resolve) => {
        // The deadline timer stays referenced: the race is awaited, so
        // releasing it lets the loop drain while the kill is still in
        // flight. The `finally` below clears it once the race settles.
        timer = setTimeout(() => {
          log('Remote kill deadline elapsed: answering fenced while persistence/bye continue in background');
          // MAJOR-3: report the per-link acks that actually settled inside
          // the window — a fast workstation `bye` stays truthful even when
          // slow persistence outlives the deadline.
          resolve(getAck?.() ?? { ackedByWorkstation: false });
        }, deadlineMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readSecretRef(env: Environment, key: string): string {
  const value = env[key];
  if (!value || !secretRefPattern.test(value)) {
    invalid(key, 'must be a lowercase secret reference name');
  }
  return value;
}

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
 * BLOCKER-5: allowlist and secret references for the live auth-hono 0.19.0
 * policy. The owner is always allowlisted; the step-up `returnTo` allowlist
 * always contains the done page the ceremony entry point uses.
 */
function readMondayAuthConfig(env: Environment, ownerUserId: string): MondayAuthConfig {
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
  const previousRef = env.REMOTE_PREVIOUS_SESSION_KEY_REF;
  if (previousRef !== undefined && !secretRefPattern.test(previousRef)) {
    invalid('REMOTE_PREVIOUS_SESSION_KEY_REF', 'must be a lowercase secret reference name');
  }
  return Object.freeze({
    clientSecretRef: readSecretRef(env, 'REMOTE_OIDC_CLIENT_SECRET_REF'),
    sessionKeyRef: readSecretRef(env, 'REMOTE_SESSION_KEY_REF'),
    ...(previousRef === undefined ? {} : { previousSessionKeyRef: previousRef }),
    allowedUserIds: Object.freeze([...allowedUserIds]),
    allowedStepUpReturnPaths: Object.freeze([...allowedStepUpReturnPaths]),
  });
}

/** BLOCKER-6: the UTC error bound is operator-verified, never a bare constant. */
function readUtcErrorBoundMs(env: Environment): number {
  const raw = env.REMOTE_UTC_ERROR_BOUND_MS;
  if (raw === undefined || !/^[0-9]+$/u.test(raw)) {
    invalid('REMOTE_UTC_ERROR_BOUND_MS', 'must be a whole number of milliseconds from 1 to 250');
  }
  const boundMs = Number(raw);
  if (!Number.isSafeInteger(boundMs) || boundMs < 1 || boundMs > 250) {
    invalid('REMOTE_UTC_ERROR_BOUND_MS', 'must be a whole number of milliseconds from 1 to 250');
  }
  return boundMs;
}

/** A session-key file holds base64 of exactly 32 AES-256-GCM bytes, nothing else. */
export function decodeSessionKeyFile(contents: string, key: string): Uint8Array {
  const raw = contents.trim();
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(Buffer.from(raw, 'base64'));
  } catch {
    invalid(key, 'must be base64 of exactly 32 bytes');
  }
  if (bytes.length !== 32 || Buffer.from(bytes).toString('base64') !== raw) {
    invalid(key, 'must be base64 of exactly 32 bytes');
  }
  return bytes;
}

export function readMondayServerConfig(
  env: Environment,
  options: ReadMondayConfigOptions = {},
): MondayServerConfig {
  const readCredential = options.readCredential ?? ((file: string) => readFileSync(file, 'utf8'));
  const now = options.now ?? Date.now;

  // Strip only the composition-root keys the merged base parser does not know; the
  // tenant-scope keys stay in `baseEnv` because the base parser requires them.
  const baseEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!compositionKeys.has(key)) baseEnv[key] = value;
  }

  const ownerUserId = requiredValue(env, 'REMOTE_OWNER_USER_ID');
  const nodeId = requiredValue(env, 'REMOTE_PINNED_NODE_ID');
  const enrollmentRef = env.REMOTE_ENROLMENT_REF === undefined
    ? 'remote-pinned-node'
    : requiredValue(env, 'REMOTE_ENROLMENT_REF');

  const publicKeyRef = requiredValue(env, 'REMOTE_PINNED_NODE_PUBLIC_KEY_REF');
  if (!secretRefPattern.test(publicKeyRef)) {
    invalid('REMOTE_PINNED_NODE_PUBLIC_KEY_REF', 'must be a lowercase secret reference name');
  }
  const publicKeyPath = credentialFile('REMOTE_PINNED_NODE_PUBLIC_KEY_REF');
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(readSecretFile(publicKeyPath, readCredential));
  } catch {
    invalid('REMOTE_PINNED_NODE_PUBLIC_KEY_REF', 'must reference a valid Ed25519 public key');
  }
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    invalid('REMOTE_PINNED_NODE_PUBLIC_KEY_REF', 'must be an Ed25519 public key');
  }

  const expiresRaw = requiredValue(env, 'REMOTE_V1_EXPIRES_AT');
  if (!isoUtcPattern.test(expiresRaw)) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be a canonical UTC ISO-8601 timestamp');
  }
  const v1ExpiresAtMs = Date.parse(expiresRaw);
  const normalizedRaw = expiresRaw.includes('.') ? expiresRaw : expiresRaw.replace(/Z$/u, '.000Z');
  if (!Number.isFinite(v1ExpiresAtMs) || new Date(v1ExpiresAtMs).toISOString() !== normalizedRaw) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be a valid calendar UTC ISO-8601 timestamp');
  }
  const deltaMs = v1ExpiresAtMs - now();
  if (deltaMs <= 0 || deltaMs > maxTimeboxMs) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be within the mandatory 14-day timebox');
  }

  // The base parser runs after this scope's own validations so their specific
  // messages are the ones thrown; it re-validates the same keys, requires them,
  // and enforces the strict unknown-key check on everything else.
  const base = readRemoteConfig(baseEnv, { now: now() });

  // Review #9: this deployment requires probing the database audit sink.
  if (base.audit.backend !== 'postgres') {
    invalid('REMOTE_AUDIT_BACKEND', 'must be postgres for this deployment');
  }

  const cookieName = env.REMOTE_COOKIE_NAME ?? '__Host-remote_session';
  if (!cookieNamePattern.test(cookieName)) {
    invalid('REMOTE_COOKIE_NAME', 'must be a __Host- cookie name');
  }

  const parseHttpUrl = (key: string): string => {
    const raw = requiredValue(env, key);
    const parsed = URL.parse(raw);
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
        parsed.username || parsed.password || /[\\?#]/u.test(raw)) {
      invalid(key, 'must be a canonical HTTP(S) URL without credentials, query, or fragment');
    }
    return raw;
  };
  const apiBaseUrl = env.REMOTE_API_BASE_URL !== undefined ? parseHttpUrl('REMOTE_API_BASE_URL') : undefined;
  const apiClientId = env.REMOTE_API_CLIENT_ID !== undefined ? requiredValue(env, 'REMOTE_API_CLIENT_ID') : undefined;
  const apiClientSecretRef = env.REMOTE_API_CLIENT_SECRET_REF;
  if (apiClientSecretRef !== undefined && !secretRefPattern.test(apiClientSecretRef)) {
    invalid('REMOTE_API_CLIENT_SECRET_REF', 'must be a lowercase secret reference name');
  }
  const apiIssuerUrl = env.REMOTE_API_ISSUER_URL !== undefined ? parseHttpUrl('REMOTE_API_ISSUER_URL') : undefined;
  const apiResourceUri = env.REMOTE_API_RESOURCE_URI !== undefined ? parseHttpUrl('REMOTE_API_RESOURCE_URI') : undefined;
  const apiTokenEndpoint = env.REMOTE_API_TOKEN_ENDPOINT !== undefined ? parseHttpUrl('REMOTE_API_TOKEN_ENDPOINT') : undefined;
  const allowUnauthRaw = env.REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY;
  if (allowUnauthRaw !== undefined && allowUnauthRaw !== 'true' && allowUnauthRaw !== 'false') {
    invalid('REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY', 'must be true or false');
  }
  const apiAllowUnauthenticatedVerify = allowUnauthRaw === 'true';
  const credentialEntries: readonly [string, string | undefined][] = [
    ['REMOTE_API_CLIENT_ID', apiClientId],
    ['REMOTE_API_CLIENT_SECRET_REF', apiClientSecretRef],
    ['REMOTE_API_ISSUER_URL', apiIssuerUrl],
    ['REMOTE_API_RESOURCE_URI', apiResourceUri],
    ['REMOTE_API_TOKEN_ENDPOINT', apiTokenEndpoint],
  ];
  const firstCredentialKey = credentialEntries.find(([, value]) => value !== undefined)?.[0];
  if (apiAllowUnauthenticatedVerify) {
    if (!apiBaseUrl) {
      invalid('REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY', 'requires REMOTE_API_BASE_URL');
    }
    if (firstCredentialKey) {
      invalid('REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY', 'cannot be combined with Remote API client credentials');
    }
  } else if (firstCredentialKey) {
    if (!apiBaseUrl) invalid(firstCredentialKey, 'requires REMOTE_API_BASE_URL');
    if (!apiClientId) invalid('REMOTE_API_CLIENT_ID', 'is required when Remote API client credentials are set');
    if (!apiClientSecretRef) invalid('REMOTE_API_CLIENT_SECRET_REF', 'is required when Remote API client credentials are set');
    if (!apiIssuerUrl) invalid('REMOTE_API_ISSUER_URL', 'is required when Remote API client credentials are set');
    if (!apiResourceUri) invalid('REMOTE_API_RESOURCE_URI', 'is required when Remote API client credentials are set');
    if (apiTokenEndpoint && new URL(apiTokenEndpoint).origin !== new URL(apiIssuerUrl).origin) {
      invalid('REMOTE_API_TOKEN_ENDPOINT', 'must share origin with REMOTE_API_ISSUER_URL');
    }
  } else if (apiBaseUrl) {
    invalid(
      'REMOTE_API_CLIENT_ID',
      'is required when REMOTE_API_BASE_URL is set (or set REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY=true for the local gate)',
    );
  }

  return Object.freeze({
    base,
    tenantId: base.tenantId,
    ownerUserId,
    nodeId,
    enrollmentRef,
    publicKeyRef,
    publicKeyPath,
    publicKey,
    v1ExpiresAtMs,
    cookieName,
    publicPort: parsePort(env, 'REMOTE_PUBLIC_PORT', defaultPublicPort),
    healthPort: parsePort(env, 'REMOTE_HEALTH_PORT', defaultHealthPort),
    uiDistDir: env.REMOTE_UI_DIST_DIR ?? resolve(process.cwd(), 'dist/ui'),
    ...(env.REMOTE_CLIENT_PROFILE_PATH ? { clientProfilePath: env.REMOTE_CLIENT_PROFILE_PATH } : {}),
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    ...(apiClientId ? { apiClientId } : {}),
    ...(apiClientSecretRef ? { apiClientSecretRef } : {}),
    ...(apiIssuerUrl ? { apiIssuerUrl } : {}),
    ...(apiResourceUri ? { apiResourceUri } : {}),
    ...(apiTokenEndpoint ? { apiTokenEndpoint } : {}),
    ...(apiAllowUnauthenticatedVerify ? { apiAllowUnauthenticatedVerify } : {}),
    auth: readMondayAuthConfig(env, ownerUserId),
    utcErrorBoundMs: readUtcErrorBoundMs(env),
  });
}

export function buildContentSecurityPolicy(publicOrigin: string): string {
  const host = new URL(publicOrigin).host;
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    `connect-src 'self' wss://${host}`,
    "frame-ancestors 'none'",
  ].join('; ');
}

function mountStaticUi(app: Hono, uiDistDir: string, publicOrigin: string, siteLogin: SiteLoginAdapter): void {
  const rootDir = resolve(uiDistDir);
  const csp = buildContentSecurityPolicy(publicOrigin);

  app.get('*', async (context) => {
    const pathname = new URL(context.req.url).pathname;
    if (pathname.startsWith('/auth/') || pathname === '/auth' || pathname.startsWith('/api/')) {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const relativePath = pathname === '/' || pathname === approvalPath ? 'index.html' : pathname.replace(/^\/+/u, '');
    const target = resolve(rootDir, relativePath);
    if (target !== rootDir && !target.startsWith(rootDir + sep)) {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    let body: Buffer;
    try {
      body = await readFile(target);
    } catch {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const ext = extname(target).toLowerCase();
    if (ext === '.html' && !await siteLogin.verifyOwnerSession(context.req.raw)) {
      const headers = new Headers({ 'Cache-Control': 'no-store', 'Content-Security-Policy': csp });
      // A more specific exclusion wins even when the client also sends */*.
      const ranges = parseAccept(context.req.header('accept') ?? '*/*');
      const quality = (type: string) => ranges.find((range) => range.type.toLowerCase() === type)?.q;
      if (!(quality('text/html') ?? quality('text/*') ?? quality('*/*'))) return new Response(null, { status: 401, headers });
      const returnTo = approvalPath + new URL(context.req.url).search;
      headers.set('Location', pathname === approvalPath ? '/auth/login?return_to=' + encodeURIComponent(returnTo) : '/auth/login');
      return new Response(null, { status: 302, headers });
    }
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        'Content-Type': contentTypes[ext] ?? 'application/octet-stream',
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
        // Like the step-up popup, keep Origin on the local form POST in Chromium.
        'Referrer-Policy': pathname === approvalPath ? 'same-origin' : 'no-referrer',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
      },
    });
  });
}

export interface MondayRuntimeDeps {
  readonly readCredential?: (path: string) => string;
  readonly clock?: BrokerClock;
  /**
   * BLOCKER-5: `true` builds the production `@sentropic/auth-hono`
   * site-login, ceremony and proof source from the Monday config and the
   * mounted credential files, refusing startup when they are absent. Explicit
   * backend deps and this flag never mix.
   */
  readonly useLiveAuth?: boolean;
  readonly siteLoginBackend?: SiteLoginBackend;
  /** Test seam: an explicit ceremony backend always beats the live one. */
  readonly stepUpCeremony?: StepUpCeremonyBackend;
  readonly stepUpProofSource?: StepUpProofSource;
  readonly stepUpJtiStore?: StepUpJtiStore;
  readonly stepUpGate?: StepUpGatePort;
  readonly lookupApprovedKey?: Parameters<typeof createTrunkAdapter>[0]['lookup'];
  readonly controlStateStore?: ControlStateStore;
  readonly brokerGeneration?: BrokerGeneration;
  /** Test seam: pool for the internally created broker generation. */
  readonly brokerGenerationPool?: BrokerGenerationPool;
  /** r4 §4.3.2: the suspend-aware qualified clock (Linux CLOCK_BOOTTIME adapter by default). */
  readonly qualifiedClock?: QualifiedClockPort;
  readonly reconciler?: AuditReconciler;
  readonly auditSink?: AuditSinkPort<BrokerReceipt> & { close?(): Promise<void> };
  readonly host?: string;
  readonly log?: (message: string) => void;
  readonly termInBatchMs?: number;
  readonly auditTimeoutMs?: number;
  /** §4.3.9: called once when this broker is superseded (the CLI exits 1). */
  readonly onSuperseded?: () => void;
  /** S3 (Q3): test seam overriding the production API workspace verifier. */
  readonly verifyWorkspace?: WorkspaceVerifier;
}

export interface MondayRemoteRuntime {
  readonly config: MondayServerConfig;
  readonly host: RemoteMeshHost;
  readonly trunk: TrunkAdapter;
  readonly audit: BrokerAudit;
  readonly controlState: ControlStateStore;
  start(): Promise<{ readonly publicPort: number; readonly healthPort: number }>;
  stop(): Promise<void>;
}

function createAuditSink(
  config: RemoteConfig,
  readCredential: (file: string) => string,
  clock: BrokerClock,
  log: (message: string) => void,
): AuditSinkPort<BrokerReceipt> & { close?(): Promise<void> } {
  if (config.audit.backend === 'postgres') {
    const connectionString = readSecretFile(config.audit.credentialPath, readCredential);
    return new AuditPgSink<BrokerReceipt>({ connectionString, now: () => clock.now(), log });
  }
  const url = readSecretFile(config.audit.endpointPath, readCredential);
  const credential = readSecretFile(config.audit.credentialPath, readCredential);
  return new AuditHttpSink<BrokerReceipt>({ url, credential });
}

export function createMondayRemoteRuntime(
  config: MondayServerConfig,
  deps: MondayRuntimeDeps = {},
): MondayRemoteRuntime {
  const clock = deps.clock ?? systemClock;
  const readCredential = deps.readCredential ?? ((file: string) => readFileSync(file, 'utf8'));
  const log = deps.log ?? ((message: string) => { process.stderr.write(message + '\n'); });

  const auditSink = deps.auditSink ?? createAuditSink(config.base, readCredential, clock, log);
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: auditSink,
    // MAJOR-4: audit saturation fences write control at once — grants,
    // ceremonies, tickets and queued forwards die, leases release, and the
    // trunk closes — instead of mutating while outcomes are shed.
    onSaturated: () => {
      if (auditSink instanceof AuditPgSink) auditSink.invalidateReadiness();
      server.invalidateAuthorizations('audit-saturated');
      server.releaseAllLeases();
      trunk.closeTrunk('unconfirmed');
      server.refreshConnState();
    },
  });

  const dbConnectionString = !deps.stepUpJtiStore || !deps.controlStateStore
    ? readSecretFile(credentialFile('REMOTE_DB_URL_REF'), readCredential)
    : undefined;

  const jtiStore = deps.stepUpJtiStore ?? new PgStepUpJtiStore({
    connectionString: dbConnectionString,
    now: () => clock.now(),
    log,
  });
  const controlState = deps.controlStateStore ?? new PgControlStateStore({
    connectionString: dbConnectionString,
    now: () => clock.now(),
    log,
  });
  // BLOCKER-5: production replaces the three placeholders at this composition
  // root with the pinned `@sentropic/auth-hono` backends. The JTI store
  // above doubles as the library's `stepUpJtiStore`, so both sides share one
  // single-use consumption row.
  let liveAuth: LiveAuth | undefined;
  if (deps.useLiveAuth === true) {
    if (deps.siteLoginBackend !== undefined || deps.stepUpCeremony !== undefined ||
        deps.stepUpProofSource !== undefined || deps.stepUpGate !== undefined) {
      throw new Error('Invalid Remote Monday configuration: useLiveAuth never mixes with explicit auth deps');
    }
    const clientSecret = readSecretFile(credentialFile('REMOTE_OIDC_CLIENT_SECRET_REF'), readCredential);
    if (!clientSecret || /[\s\x00-\x1f\x7f]/u.test(clientSecret)) {
      throw new Error('Invalid Remote Monday configuration: OIDC client secret must be nonempty');
    }
    const sessionKey = decodeSessionKeyFile(
      readSecretFile(credentialFile('REMOTE_SESSION_KEY_REF'), readCredential),
      'REMOTE_SESSION_KEY_REF',
    );
    const previousRef = config.auth.previousSessionKeyRef;
    const previousSessionKey = previousRef === undefined ? undefined : decodeSessionKeyFile(
      readSecretFile(credentialFile('REMOTE_PREVIOUS_SESSION_KEY_REF'), readCredential),
      'REMOTE_PREVIOUS_SESSION_KEY_REF',
    );
    // The server JTI store doubles as the library's `stepUpJtiStore`: its
    // `markConsumed` is the same single-use row the gate consumes through.
    const libraryJtiStore = {
      markConsumed: (jti: string, record?: ConsumedStepUpJtiRecord): Promise<boolean> => {
        if (!jtiStore.markConsumed) throw new Error('step-up store unavailable');
        return jtiStore.markConsumed(jti, record);
      },
    };
    liveAuth = createLiveAuth(buildSiteLoginPolicy({
      publicOrigin: config.base.publicOrigin,
      meshId: config.base.meshId,
      tenantId: config.tenantId,
      issuer: config.base.oidcIssuer,
      clientId: config.base.oidcClientId,
      clientSecret,
      redirectUri: config.base.oidcRedirectUri,
      cookieName: config.cookieName as `__Host-${string}`,
      sessionKey,
      ...(previousSessionKey === undefined ? {} : { previousSessionKey }),
      allowedUserIds: config.auth.allowedUserIds,
      allowedStepUpReturnPaths: config.auth.allowedStepUpReturnPaths,
      stepUpJtiStore: libraryJtiStore,
      maxStepUpProofAgeSeconds: config.base.maxStepUpProofAge,
      now: () => clock.now(),
    }));
  }
  const stepUpGate = deps.stepUpGate ?? createStepUpGate({
    proofSource: deps.stepUpProofSource ?? liveAuth?.proofSource ?? createUnavailableStepUpProofSource(),
    jtiStore,
    clock,
    maxProofAgeSeconds: config.base.maxStepUpProofAge,
    log,
    // BLOCKER-5: the gate consumes through the library handle so the live
    // proof is pruned, consumption is recorded and `revokeStepUpAuthorizations`
    // on kill actually drops the per-binding authorization. The shared row
    // behind `markConsumed` is the same `jtiStore` the gate falls back to
    // without a live stack.
    ...(liveAuth ? {
      libraryConsume: async (request) => {
        const consumed = await liveAuth.handle.consumeStepUpProof({
          siteSessionId: request.siteSessionId,
          userId: request.userId,
          purpose: request.purpose,
          targetId: request.targetId,
          binding: { kind: request.binding.kind, value: request.binding.value },
        });
        if (!consumed.ok) return { ok: false, code: consumed.code };
        return {
          ok: true,
          jti: consumed.proof.jti,
          expiresAtMs: consumed.proof.expiresAt,
          authorizationExpiresAtMs: consumed.authorization.expiresAt,
        };
      },
    } : {}),
  });
  const stepUpCeremony = deps.stepUpCeremony ?? liveAuth?.ceremony ?? createStubStepUpCeremonyBackend();

  // §4.3.2 M5: the suspend-aware qualified clock (Linux CLOCK_BOOTTIME adapter).
  // The bound is the operator-verified `REMOTE_UTC_ERROR_BOUND_MS`; without a
  // qualified sample no generation authority can be installed (§4.3.9) and the
  // data plane is fenced.
  const qualifiedClock = deps.qualifiedClock ?? createLinuxQualifiedClock({
    verifiedUtcErrorBoundMs: config.utcErrorBoundMs,
  });
  const clockQualified = () => qualifiedClock.sample() !== null;

  // §4.3.9 broker-generation fencing. The hooks close sockets and fence the
  // broker the moment the generation can no longer be confirmed.
  let superseded = false;
  let generationLost = false;
  let clockFenced = false;
  const brokerGeneration = deps.brokerGeneration ?? createBrokerGeneration({
    connectionString: dbConnectionString,
    pool: deps.brokerGenerationPool,
    clock,
    qualifiedClock,
    v1ExpiresAtMs: config.v1ExpiresAtMs,
    log,
    hooks: {
      onSuperseded: () => {
        if (superseded) return;
        superseded = true;
        audit.record('broker-superseded');
        server.invalidateAuthorizations('superseded');
        server.releaseAllLeases();
        trunk.closeTrunk('superseded');
        host.closeBrowsers(1001);
        deps.onSuperseded?.();
      },
      onGenerationLost: () => {
        if (generationLost || superseded) return;
        generationLost = true;
        audit.record('broker-generation-unconfirmed');
        server.invalidateAuthorizations('generation-unconfirmed');
        server.closeTrunk();
        trunk.closeTrunk('unconfirmed');
      },
      onAuthorityExpired: (info) => {
        // §4.3.9 loss of generation authority: refuse the data plane, invalidate
        // grants and ceremonies, release leases, close the trunk and enter
        // recovery-required through the restrictive-transition path (persisted
        // in the background unless already superseded).
        audit.record('broker-authority-expired');
        server.invalidateAuthorizations('authority-expired');
        server.releaseAllLeases();
        // Single hard-expiry close path: when the timebox ceiling itself is
        // reached (the watchdog's utcUpper bound), the trunk sends the
        // enrol.lifecycle notice and closes 1008 — the generic close would
        // drop the notice — and no recovery-required latch is due for a
        // plain timebox end.
        // m3-r2 + fix4: the watchdog always classifies (checkAuthority
        // passes info.hardExpiry on its only call path) — the clock
        // fallback is dead code, and a non-hard loss inside the final
        // bound window is not upgraded.
        const hardExpiry = info.hardExpiry;
        if (hardExpiry) {
          trunk.enforceHardExpiry();
        } else {
          trunk.closeTrunk('authority-expired');
          if (!superseded) {
            void controlState.restrict('recovery_required', { reason: 'authority-expired' }).catch(() => undefined);
          }
        }
        server.refreshConnState();
      },
      onHeartbeatRow: (row) => {
        // §4.3.9: merge the full durable row. A restrictive transition written
        // by another broker immediately invalidates authorization, stops
        // renewals, releases leases and republishes conn.state.
        // M1-r2: compare the pre-merge snapshot, not a stale boolean. A local
        // kill latched `killed` synchronously (0 ms fence) before any
        // heartbeat can arrive, so `wasKilled` is already true there; at boot
        // the claim merge finds no trunk links yet, so the local-only kill
        // below no-ops instead of re-writing the durable latch.
        const wasKilled = controlState.snapshot().killed;
        controlState.mergeRow?.(row);
        const snap = controlState.snapshot();
        if (!wasKilled && snap.killed) {
          // m3 + M1-r2: another broker killed the node and the latch is
          // already durable in PostgreSQL. Run the LOCAL-ONLY trunk kill
          // before refreshConnState below can drop the link: the workstation
          // gets the `kill` record and its bye wait, not a bare close 1000,
          // and no second restrictive write or audit receipt is issued.
          void trunk.killAll({ reason: 'killed', persist: false }).catch(() => undefined);
        }
        if (snap.killed || snap.quarantined || snap.recoveryRequired) {
          server.invalidateAuthorizations('durable-restriction-discovered');
          server.releaseAllLeases();
          server.refreshConnState();
          return;
        }
        // After a successful heartbeat, renew native authority on every live
        // link — only once the predecessor barrier completed and the
        // request-anchored window is still valid.
        const st = brokerGeneration.state();
        if (brokerGeneration.barrierComplete() && brokerGeneration.authorityValid() &&
            st.brokerGeneration !== null && st.bootId !== null && st.authorityExpiresAtMs !== null) {
          trunk.renewAuthority({
            brokerGeneration: st.brokerGeneration,
            bootId: st.bootId,
            stateGeneration: st.stateGeneration,
            trunkId: '',
            authorityExpiresAtMs: st.authorityExpiresAtMs,
          });
        }
      },
      onBarrierComplete: () => {
        audit.record('predecessor-barrier-complete');
      },
    },
  });
  const reconciler = deps.reconciler ?? createAuditReconciler({
    connectionString: dbConnectionString,
    log,
  });
  /** `false` while the generation is unconfirmed or this broker was superseded. */
  const generationConfirmed = () => !superseded && brokerGeneration.isConfirmed();

  const app = new Hono();
  const csp = buildContentSecurityPolicy(config.base.publicOrigin);
  let server!: ReturnType<typeof createRemoteServer>;

  const enrollment = dbConnectionString && liveAuth
    ? createEnrollmentStore(config, dbConnectionString, auditSink, () => clock.now(), log,
      decodeSessionKeyFile(readSecretFile(credentialFile('REMOTE_REFRESH_NONCE_KEY_REF'), readCredential),
        'REMOTE_REFRESH_NONCE_KEY_REF')) : undefined;
  const trunk = createTrunkAdapter({
    meshId: config.base.meshId,
    endpoint: config.base.endpoint,
    tenantId: config.tenantId,
    userId: config.ownerUserId,
    lookup: enrollment?.lookup ?? deps.lookupApprovedKey ?? (() => undefined),
    publicKey: config.publicKey,
    v1ExpiresAtMs: config.v1ExpiresAtMs,
    clock,
    audit,
    controlState,
    generationConfirmed,
    // r4 §4.3.9: no trunk `ready` before the predecessor barrier completed, and
    // `ready`/`authority.renew` carry the request-anchored authority window.
    barrierComplete: () => brokerGeneration.barrierComplete(),
    authority: () => {
      const st = brokerGeneration.state();
      if (st.brokerGeneration === null || st.bootId === null || st.authorityExpiresAtMs === null) return undefined;
      return {
        brokerGeneration: st.brokerGeneration,
        bootId: st.bootId,
        stateGeneration: st.stateGeneration,
        trunkId: '',
        authorityExpiresAtMs: st.authorityExpiresAtMs,
      };
    },
    onFenceLocal: (reason) => {
      // M4: the trunk fenced locally before the duplicate probe — mirror the
      // fence on the broker side (grants, ceremonies, queued forwards, leases).
      server.invalidateAuthorizations(reason);
      server.releaseAllLeases();
      server.refreshConnState();
    },
  });

  const siteLogin = createSiteLoginAdapter({
    backend: deps.siteLoginBackend ?? liveAuth?.backend,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    meshId: config.base.meshId,
    tenantId: config.tenantId,
    ownerUserId: config.ownerUserId,
    audit,
    onLogout: (siteSessionId) => {
      liveAuth?.forgetSession(siteSessionId);
      server.logout(siteSessionId);
    },
    kill: async ({ revokeKey, siteSessionId }) => {
      // MAJOR-3 (§4.3.3, SAT-07/13): the local fence comes before the first
      // await, and the single restrictive persistence plus the `bye` wait run
      // concurrently under one deadline under 2 s. The trunk's `restrict` is
      // the single owner of the kill transition, so the reported generation is
      // read after both settle instead of one increment behind.
      void stepUpCeremony.revokeStepUpAuthorizations(siteSessionId).catch(() => undefined);
      server.killAll();
      const killSettled = trunk.killAll({ reason: 'owner-kill', revokeKey });
      // MAJOR-3: the generation is read after the race, and the ack comes
      // from the per-link state that settled inside the window.
      const ack = await withKillDeadline(killSettled, killDeadlineMs, log, () => trunk.killAckSnapshot());
      host.closeBrowsers(1000);
      // §4.3.3: fenced / persisted / workstationAcked reported separately;
      // stateGeneration serialized as a decimal string on the wire.
      const result: KillWireResult = {
        fenced: true,
        persisted: !controlState.pendingRestrictive(),
        workstationAcked: ack.ackedByWorkstation,
        stateGeneration: String(controlState.snapshot().stateGeneration),
      };
      return result;
    },
  });

  const health = createRemoteHealth(config.base, {
    authority: {
      bindingCompatible: (binding) =>
        binding.meshId === config.base.meshId && binding.endpoint === config.base.endpoint,
      // Review #9: fail closed (503) when timebox expired or placeholder auth/step-up backends are active.
      isReady: async () => {
        if (clock.now() >= config.v1ExpiresAtMs) return false;
        const [loginOk, stepUpOk] = await Promise.all([
          Promise.resolve(siteLogin.isAvailable()),
          Promise.resolve(stepUpGate.isAvailable?.() ?? true),
        ]);
        return loginOk === true && stepUpOk === true;
      },
    },
    database: {
      // Review #8: verify real table presence via to_regclass(), not SELECT 1.
      schemaCompatible: async () => {
        const [jtiOk, ctlOk, enrollmentOk] = await Promise.all([
          Promise.resolve(jtiStore.schemaCompatible ? jtiStore.schemaCompatible() : jtiStore.isReady()),
          Promise.resolve(controlState.schemaCompatible()),
          enrollment?.schemaCompatible() ?? true,
        ]);
        return jtiOk === true && ctlOk === true && enrollmentOk === true;
      },
      isReady: async () => {
        const [jtiOk, ctlOk] = await Promise.all([
          Promise.resolve(jtiStore.isReady()),
          Promise.resolve(controlState.isReady()),
        ]);
        return jtiOk === true && ctlOk === true;
      },
    },
    audit: {
      // Review #9: refuse non-probing AuditHttpSink; reflect live write-ahead audit health
      // and allow clean recovery once a fresh sink readiness probe succeeds.
      isReady: async () => {
        if (auditSink instanceof AuditHttpSink) return false;
        const sinkReady = (await auditSink.isReady()) === true;
        if (!sinkReady) return false;
        if (!server.isAuditHealthy()) server.resetAuditHealthy();
        return true;
      },
    },
    broker: {
      isAccepting: () => server.isAccepting(),
      isSuperseded: () => superseded,
    },
  }, async (): Promise<ControlPlaneStatus> => {
    // §3.5 D6 r4: /healthz/control reports pg, audit, clockQualified,
    // brokerGenerationConfirmedAgeMs, brokerGeneration, stateGeneration,
    // fencedThroughGeneration (decimal strings), brokerFencePending, latches,
    // pendingRestrictive and runState. Always 200 — diagnostic only.
    const snap = controlState.snapshot();
    const gen = brokerGeneration.state();
    let pgOk = true;
    let auditOk = true;
    try { pgOk = (await controlState.isReady()) === true; } catch { pgOk = false; }
    // Mirror the audit check: a non-probing HTTP sink is never "up".
    try {
      auditOk = auditSink instanceof AuditHttpSink ? false : (await auditSink.isReady()) === true;
    } catch { auditOk = false; }
    const latches = [
      ...(snap.killed ? ['killed'] as const : []),
      ...(snap.quarantined ? ['quarantined'] as const : []),
      ...(snap.recoveryRequired ? ['recovery_required'] as const : []),
    ];
    // MINOR-9: `brokerGeneration`/run state come from the generation module
    // (the store snapshot can lag in compositions where the in-memory store
    // never merges the claim row, and a startup test pins the live-module
    // value); `stateGeneration`/`fencedThroughGeneration`/latches come from
    // the store snapshot. The two sources agree after a claim merge; this is
    // diagnostic hygiene only. The age is an explicit `null` until the
    // first confirmation.
    return {
      pg: pgOk,
      audit: auditOk,
      clockQualified: clockQualified(),
      brokerGenerationConfirmedAgeMs: Number.isFinite(gen.confirmedAgeMs) ? gen.confirmedAgeMs : null,
      brokerGeneration: gen.brokerGeneration === null ? null : String(gen.brokerGeneration),
      stateGeneration: String(snap.stateGeneration),
      fencedThroughGeneration: String(snap.fencedThroughGeneration),
      brokerFencePending: !gen.barrierComplete,
      latches,
      pendingRestrictive: controlState.pendingRestrictive(),
      runState: gen.runState ?? 'unknown',
      superseded,
    };
  });

  const host = createRemoteMeshHost({
    app,
    audit,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    meshId: config.base.meshId,
    tenantId: config.tenantId,
    trunk,
    health: (request) => health.probe(request),
    host: deps.host,
    log,
  });

  const clientProfile: VerifiedClientProfile | undefined = config.clientProfilePath
    ? verifyClientProfileBytes(readFileSync(config.clientProfilePath, 'utf8'), config.base) : undefined;
  if (enrollment && liveAuth) {
    mountEnrollment(app, enrollment, config.base.publicOrigin, siteLogin, liveAuth, stepUpGate, clientProfile);
  }

  // Mount popup step-up HTML and 2FA-gated recovery routes before auth wildcard fallback.
  mountControlRoutes(app, {
    origin: config.base.publicOrigin,
    meshId: config.base.meshId,
    tenantId: config.tenantId,
    keyFingerprint: trunk.keyFingerprint,
    uiDistDir: config.uiDistDir,
    csp,
    audit,
    controlState,
    stepUpGate,
    stepUpCeremony,
    recovery: {
      reserveRecoveryChallenge: (id) => server.reserveRecoveryChallenge(id),
      releaseRecoveryChallenge: (id) => server.releaseRecoveryChallenge(id),
      completeRecoveryChallenge: (id, outcome) => server.completeRecoveryChallenge(id, outcome),
      isRecoveryChallengeContended: (id) => server.isRecoveryChallengeContended(id),
      authorizationFence: () => server.authorizationFence(),
      refreshConnState: () => server.refreshConnState(),
      isConnectionLive: (connectionId, siteSessionId) => server.isConnectionLive(connectionId, siteSessionId),
      redeemStartTicket: (ticket) => server.redeemStartTicket(ticket),
    },
    isGenerationConfirmed: () => generationConfirmed(),
    barrierComplete: () => brokerGeneration.barrierComplete(),
    authorityValid: () => brokerGeneration.authorityValid(),
    authorityExpiresAtMs: () => brokerGeneration.state().authorityExpiresAtMs,
    clockQualified: () => clockQualified(),
    brokerCaller: () => {
      const st = brokerGeneration.state();
      return st.brokerGeneration !== null && st.bootId !== null
        ? { brokerGeneration: st.brokerGeneration, bootId: st.bootId }
        : undefined;
    },
    verifyOwnerSession: (request) => siteLogin.verifyOwnerSession(request),
    clock,
    auditTimeoutMs: deps.auditTimeoutMs,
  });

  const failClosedWorkspaceVerifier: WorkspaceVerifier = async () => null;
  const apiClientSecret = config.apiClientSecretRef
    ? readSecretFile(credentialFile('REMOTE_API_CLIENT_SECRET_REF'), readCredential)
    : undefined;
  if (apiClientSecret !== undefined && (!apiClientSecret || /[\s\x00-\x1f\x7f]/u.test(apiClientSecret))) {
    throw new Error('Invalid Remote Monday configuration: REMOTE_API_CLIENT_SECRET_REF must be nonempty');
  }
  const apiTokenSource = config.apiBaseUrl && config.apiClientId && apiClientSecret
    && config.apiIssuerUrl && config.apiResourceUri
    ? createApiTokenSource({
        issuerUrl: config.apiIssuerUrl,
        resourceUri: config.apiResourceUri,
        clientId: config.apiClientId,
        clientSecret: apiClientSecret,
        ...(config.apiTokenEndpoint ? { tokenEndpoint: config.apiTokenEndpoint } : {}),
        now: () => new Date(clock.now()),
      })
    : undefined;
  const verifyWorkspace: WorkspaceVerifier | undefined = deps.verifyWorkspace
    ?? (config.apiBaseUrl
      ? (apiTokenSource
          ? createApiWorkspaceVerifier({
              apiBaseUrl: config.apiBaseUrl,
              ...apiTokenSource,
            })
          : config.apiAllowUnauthenticatedVerify
            ? createApiWorkspaceVerifier({ apiBaseUrl: config.apiBaseUrl })
            : failClosedWorkspaceVerifier)
      : (deps.useLiveAuth === true ? failClosedWorkspaceVerifier : undefined));
  if (deps.useLiveAuth === true && !deps.verifyWorkspace && !config.apiBaseUrl) {
    log('Remote API workspace verifier unconfigured: catalogue fails closed');
  }

  server = createRemoteServer({
    root: app,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    siteLogin,
    browser: host.browserPort,
    trunk,
    audit,
    clock,
    stepUpGate,
    durableAudit: true,
    termInBatchMs: deps.termInBatchMs ?? 5,
    auditTimeoutMs: deps.auditTimeoutMs ?? 500,
    v1ExpiresAtMs: config.v1ExpiresAtMs,
    controlState,
    verifyWorkspace,
    isGenerationConfirmed: () => generationConfirmed(),
    clockQualified,
    authorityValid: () => brokerGeneration.authorityValid(),
    authorityExpiresAtMs: () => brokerGeneration.state().authorityExpiresAtMs,
    barrierComplete: () => brokerGeneration.barrierComplete(),
    brokerIdentity: () => {
      const st = brokerGeneration.state();
      return st.brokerGeneration !== null && st.bootId !== null
        ? { brokerGeneration: st.brokerGeneration, bootId: st.bootId }
        : undefined;
    },
    revokeStepUpAuthorizations: (siteSessionId) => {
      void stepUpCeremony.revokeStepUpAuthorizations(siteSessionId).catch(() => undefined);
    },
    pinnedKeyFingerprint: trunk.keyFingerprint,
    onAuditUnavailable: () => {
      if (auditSink instanceof AuditPgSink) auditSink.invalidateReadiness();
    },
    canMutate: async () => {
      try {
        await health.runMutation(() => true);
        return true;
      } catch {
        return false;
      }
    },
  });

  mountStaticUi(app, config.uiDistDir, config.base.publicOrigin, siteLogin);

  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let stopped: Promise<void> | undefined;

  return {
    config,
    host,
    trunk,
    audit,
    controlState,
    async start() {
      // §4.3.9 boot claim BEFORE any trunk link or operation is accepted. An
      // unreachable database keeps the trunk closed: static UI, login and the
      // emergency plane only.
      await enrollment?.initialize().catch(() => log('Remote enrollment database unavailable'));
      const claim = await brokerGeneration.claim();
      if (claim.kind === 'unavailable') {
        log('broker generation claim unavailable: no /trunk/v1 handshake is accepted');
      } else {
        if (claim.claim.recoveryRequired) audit.record('recovery-required');
        brokerGeneration.start();
        // §4.3.5 r4: reconcile only after the predecessor barrier completed and
        // the watermark committed, then every 30 s — never as a substitute for
        // fencing, and never as an immediate call at claim time. The caller is
        // the (generation, boot) pair.
        const caller = () => {
          const st = brokerGeneration.state();
          return st.brokerGeneration !== null && st.bootId !== null && brokerGeneration.barrierComplete()
            ? { brokerGeneration: st.brokerGeneration, bootId: st.bootId }
            : undefined;
        };
        reconciler.start(caller);
      }
      // Load persisted latch / revoked-key state before opening the listeners.
      await controlState.load().catch(() => false);
      if (jtiStore.pruneExpired) {
        pruneTimer = setInterval(() => {
          void jtiStore.pruneExpired?.().catch(() => undefined);
        }, pruneIntervalMs);
        pruneTimer.unref();
      }
      // §4.3.2: the 1 s active deadline sweep, second line behind per-lease
      // timers — plus the clock-continuity check: clock uncertainty fences the
      // data plane, invalidates grants and pending ceremonies and enters
      // recovery-required through the restrictive-transition path.
      sweepTimer = setInterval(() => {
        server.sweep();
        trunk.sweep();
        if (brokerGeneration.checkClockContinuity()) {
          clockFenced = false;
          return;
        }
        if (clockFenced || superseded) return;
        clockFenced = true;
        audit.record('clock-uncertain');
        server.invalidateAuthorizations('clock-uncertain');
        server.releaseAllLeases();
        void controlState.restrict('recovery_required', { reason: 'clock-uncertain' }).catch(() => undefined);
        server.refreshConnState();
      }, 1_000);
      sweepTimer.unref();
      const boundHealthPort = await host.listenHealth(config.healthPort);
      const boundPublicPort = await host.listenPublic(config.publicPort);
      return { publicPort: boundPublicPort, healthPort: boundHealthPort };
    },
    stop() {
      stopped ??= (async () => {
        if (pruneTimer) {
          clearInterval(pruneTimer);
          pruneTimer = undefined;
        }
        if (sweepTimer) {
          clearInterval(sweepTimer);
          sweepTimer = undefined;
        }
        // §3.5 D6 drain order: synchronous local fence → stop accepting →
        // invalidate grants and ceremonies → cancel queued forwards and release
        // leases → close browser/trunk sockets → persist admitted restrictive
        // transitions → close the HTTP listener → conditional clean-stop marker.
        host.stopAccepting();
        server.invalidateAuthorizations('drain');
        await server.drain();
        trunk.close();
        await controlState.flushPending().catch(() => false);
        await host.close();
        // The clean-stop marker is written only with zero pending or ambiguous
        // restrictive persistence and after irrevocable surrender of authority —
        // a superseded broker never writes one. Otherwise run_state stays
        // 'running' and the replacement starts locked (fail-closed).
        if (!superseded && !controlState.pendingRestrictive()) {
          await brokerGeneration.markCleanStop().catch(() => false);
        }
        reconciler.stop();
        await reconciler.close().catch(() => undefined);
        await enrollment?.close();
        await auditSink.close?.();
        await jtiStore.close?.();
        await controlState.close?.();
        await brokerGeneration.close();
      })();
      return stopped;
    },
  };
}

async function runCli(): Promise<void> {
  const config = readMondayServerConfig(process.env);
  let superseded = false;
  let shutdownStarted = false;
  const runtime = createMondayRemoteRuntime(config, {
    // Production serves real logins: the pinned auth-hono backends or nothing.
    useLiveAuth: true,
    // §4.3.9: a superseded broker fences itself, then exits 1.
    onSuperseded: () => {
      superseded = true;
      shutdown();
    },
  });
  const shutdown = () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    const hardStop = setTimeout(() => { process.exit(1); }, shutdownTimeoutMs);
    hardStop.unref();
    void runtime.stop().finally(() => {
      clearTimeout(hardStop);
      process.exit(superseded ? 1 : 0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await runtime.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Remote server startup failed';
    process.stderr.write(message + '\n');
    process.exit(1);
  });
}
