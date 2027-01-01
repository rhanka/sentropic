import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildSiteLoginPolicy, createLiveAuth } from './auth/site-login-live.ts';
import type { LiveAuth } from './auth/site-login-live.ts';
import { PgSiteSessionRevocationStore } from './auth/site-session-revocation.ts';
import type { SiteSessionRevocationStore } from '@sentropic/auth-hono/site-login';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { parseAccept } from 'hono/utils/accept';
import { createStubStepUpCeremonyBackend } from './auth/auth-hono-adapter.ts';
import type { StepUpCeremonyBackend } from './auth/auth-hono-adapter.ts';
import { BrokerAudit, isBrokerLeaseLoss } from './audit/broker.ts';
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
import type { ControlStateStore, DurableControlRow } from './server/control-state-store.ts';
import {
  createRemoteBinding, createRemoteMeshHost, dedicatedAuthority, healthPort as defaultHealthPort, publicPort as defaultPublicPort,
  type RemoteMeshHost, type RemoteMeshHostOptions, type RemoteMeshRuntime,
} from './server/mesh-host.ts';
import { createLinuxQualifiedClock } from './server/qualified-clock.ts';
import type { QualifiedClockPort } from './server/qualified-clock.ts';
import { mountChatRoutes } from './server/chat-routes.ts';
import { mountChatCommands } from './server/chat-command-routes.ts';
import { mountPhone } from './server/phone-route.ts';
import { mountChatFiles } from './server/chat-file-routes.ts';
import { chatStream } from './server/chat-stream.ts';
import { createRemoteServer } from './server/remote.ts';
import { createSiteLoginAdapter, killPath } from './server/site-login-adapter.ts';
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
import { createWorkspaceAuthority } from './server/workspace-verifier.ts';

type Environment = Readonly<Record<string, string | undefined>>;

const maxTimeboxMs = 14 * 24 * 60 * 60 * 1000;
const pruneIntervalMs = 15 * 60 * 1000;
const revocationPurgeIntervalMs = 5 * 60 * 1000;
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
  '.webmanifest': 'application/manifest+json',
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

const readProjectedFile = (file: string) => readFileSync(file, 'utf8');

function readSecretFile(path: string, reader: (file: string) => string): string {
  // Keep standalone filesystem diagnostics for the fixed projection paths.
  if (reader === readProjectedFile) return reader(path).trim();
  try {
    return reader(path).trim();
  } catch {
    // Paths are canonical projection names, never the reference or contents.
    throw new Error('Remote credential unavailable: ' + path);
  }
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

export { parseRemoteOptions as readMondayServerConfig };
export type RemoteOptions = MondayServerConfig;

export function parseRemoteOptions(
  env: Environment,
  options: ReadMondayConfigOptions = {},
): MondayServerConfig {
  const readCredential = options.readCredential ?? readProjectedFile;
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

  // Without the variable the site has no end.
  let v1ExpiresAtMs = Infinity;
  if (env.REMOTE_V1_EXPIRES_AT !== undefined) {
    const expiresRaw = requiredValue(env, 'REMOTE_V1_EXPIRES_AT');
    if (!isoUtcPattern.test(expiresRaw)) {
      invalid('REMOTE_V1_EXPIRES_AT', 'must be a canonical UTC ISO-8601 timestamp');
    }
    v1ExpiresAtMs = Date.parse(expiresRaw);
    const normalizedRaw = expiresRaw.includes('.') ? expiresRaw : expiresRaw.replace(/Z$/u, '.000Z');
    if (!Number.isFinite(v1ExpiresAtMs) || new Date(v1ExpiresAtMs).toISOString() !== normalizedRaw) {
      invalid('REMOTE_V1_EXPIRES_AT', 'must be a valid calendar UTC ISO-8601 timestamp');
    }
    const deltaMs = v1ExpiresAtMs - now();
    if (deltaMs <= 0 || deltaMs > maxTimeboxMs) {
      invalid('REMOTE_V1_EXPIRES_AT', 'must be within the 14-day timebox');
    }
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
    "img-src 'self' data: blob:",
    `connect-src 'self' wss://${host}`,
    "frame-ancestors 'none'",
    "manifest-src 'self'",
  ].join('; ');
}

export function mountStaticUi(app: Hono, uiDistDir: string, publicOrigin: string, siteLogin: SiteLoginAdapter,
  useRestrictionRead = false): void {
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
    if (ext === '.html' && !(pathname === '/' && useRestrictionRead
      ? await siteLogin.readOwnerSessionForRestriction(context.req.raw)
      : await siteLogin.verifyOwnerSession(context.req.raw))) {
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
  /**
   * Test seam: an explicit durable revocation store beats the PostgreSQL
   * one built from the application DSN in the live composition.
   */
  readonly sessionRevocationStore?: SiteSessionRevocationStore;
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
  /** S3 (Q3): test seam overriding the Cluster Mesh workspace authority. */
  readonly verifyWorkspace?: WorkspaceVerifier;
}

export interface MondayRemoteRuntime {
  readonly config: MondayServerConfig;
  readonly host: RemoteMeshHost;
  readonly trunk: TrunkAdapter;
  readonly audit: BrokerAudit;
  readonly controlState: ControlStateStore;
  state(): 'serving' | 'locked' | 'unavailable';
  start(): Promise<{ readonly publicPort: number; readonly healthPort: number }>;
  stop(): Promise<void>;
}

function databaseUrl(path: string, read: (file: string) => string) {
  const value = readSecretFile(path, read);
  const url = URL.parse(value);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Invalid Remote database credential');
  }
  return value;
}

function prepareAuditSink(
  config: RemoteConfig,
  readCredential: (file: string) => string,
  clock: BrokerClock,
  log: (message: string) => void,
): () => AuditSinkPort<BrokerReceipt> & { close?(): Promise<void> } {
  if (config.audit.backend === 'postgres') {
    const connectionString = databaseUrl(config.audit.credentialPath, readCredential);
    return () => new AuditPgSink<BrokerReceipt>({ connectionString, now: () => clock.now(), log });
  }
  const url = readSecretFile(config.audit.endpointPath, readCredential);
  const credential = readSecretFile(config.audit.credentialPath, readCredential);
  return () => new AuditHttpSink<BrokerReceipt>({ url, credential });
}

export interface RemoteDependencies extends Pick<MondayRuntimeDeps, 'readCredential' | 'log' | 'onSuperseded'> {
  readonly runtime: RemoteMeshRuntime;
}

type BrokerHost = Pick<RemoteMeshHost, 'browserPort' | 'stopAccepting' | 'finishControls' | 'closeBrowsers' | 'close'>;
type Disposable = { close?(): Promise<void> };

function prepareRemote<T extends BrokerHost>(
  config: RemoteOptions,
  deps: MondayRuntimeDeps,
  bind: (options: RemoteMeshHostOptions) => T,
) {
  const owned: Disposable[] = [];
  try {
    return composeRemote(config, deps, bind, resource => { owned.push(resource); return resource; });
  } catch (error) {
    // Construction is synchronous. Start every release before returning the original error.
    for (const resource of owned.reverse()) {
      try { void resource.close?.().catch(() => undefined); } catch { /* continue rollback */ }
    }
    throw error;
  }
}

function composeRemote<T extends BrokerHost>(
  config: RemoteOptions,
  deps: MondayRuntimeDeps,
  bind: (options: RemoteMeshHostOptions) => T,
  own: <R extends Disposable>(resource: R) => R,
) {
  const clock = deps.clock ?? systemClock;
  const readCredential = deps.readCredential ?? readProjectedFile;
  function log(message: string) {
    try {
      if (deps.log) deps.log(message);
      else process.stderr.write(message + '\n');
    } catch { /* Diagnostics cannot interrupt fencing or drain. */ }
  }

  const openAudit = deps.auditSink ? undefined : prepareAuditSink(config.base, readCredential, clock, log);
  const needsRevocationDb = deps.useLiveAuth === true && deps.sessionRevocationStore === undefined;
  const dbConnectionString = !deps.stepUpJtiStore || !deps.controlStateStore || needsRevocationDb
    ? databaseUrl(credentialFile('REMOTE_DB_URL_REF'), readCredential)
    : undefined;

  // BLOCKER-5: production replaces the three placeholders at this composition
  // root with the pinned `@sentropic/auth-hono` backends. The JTI store
  // below doubles as the library's `stepUpJtiStore`, so both sides share one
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
    // The pool opens after every credential check, so the policy reaches it lazily.
    const libraryRevocationStore: SiteSessionRevocationStore = {
      revoke: (siteSessionId, expiresAt) => revocationStore!.revoke(siteSessionId, expiresAt),
      isRevoked: (siteSessionId) => revocationStore!.isRevoked(siteSessionId),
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
      sessionRevocationStore: libraryRevocationStore,
      // The library verifies the cookie and tears down local state even
      // when durable logout must be retried.
      onLogout: (siteSessionId, session) => {
        if (session.meshId !== config.base.meshId || session.tenantId !== config.tenantId ||
            session.userId !== config.ownerUserId) return;
        server.logout(siteSessionId, session.expiresAt);
      },
      maxStepUpProofAgeSeconds: config.base.maxStepUpProofAge,
      now: () => clock.now(),
    }));
  }
  const refreshNonceKey = dbConnectionString && liveAuth
    ? decodeSessionKeyFile(readSecretFile(credentialFile('REMOTE_REFRESH_NONCE_KEY_REF'), readCredential),
        'REMOTE_REFRESH_NONCE_KEY_REF') : undefined;
  const clientProfile: VerifiedClientProfile | undefined = config.clientProfilePath
    ? verifyClientProfileBytes(readFileSync(config.clientProfilePath, 'utf8'), config.base) : undefined;

  const auditSink = deps.auditSink ?? own(openAudit!());
  const audit = new BrokerAudit({
    requireWriteProbe: true,
    log: ({ event, reason, orderId }) => {
      if (isBrokerLeaseLoss(event)) log(`Remote ${event} (${reason})`);
      // Keep the warning visible even if the audit database is down during a stop.
      if (event === 'revoke-request-ignored') log(`Remote ${event} (order ${orderId})`);
    },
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

  const jtiStore = deps.stepUpJtiStore ?? own(new PgStepUpJtiStore({
    connectionString: dbConnectionString,
    now: () => clock.now(),
    log,
  }));
  const controlState = deps.controlStateStore ?? own(new PgControlStateStore({
    onStopCommit: opId => audit.record('site-kill-all', 1, { opId, phase: 'outcome', outcome: 'applied', ...brokerIdentity() }),
    connectionString: dbConnectionString,
    now: () => clock.now(),
    log,
  }));
  const revocationPgStore = needsRevocationDb
    ? own(new PgSiteSessionRevocationStore({ connectionString: dbConnectionString, log })) : undefined;
  const revocationStore = deps.sessionRevocationStore ?? revocationPgStore;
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
  const clockQualified = () => !clockFenced && qualifiedClock.sample() !== null;

  // §4.3.9 broker-generation fencing. The hooks close sockets and fence the
  // broker the moment the generation can no longer be confirmed.
  let activated = false;
  let stopped = false;
  let pending = true;
  let superseded = false;
  let generationLost = false;
  let clockFenced = false;
  function checkClock(locked = false) {
    if (brokerGeneration.checkClockContinuity()) {
      if (locked && brokerGeneration.authorityValid()) clockFenced = false;
      return;
    }
    if (clockFenced || superseded) return;
    clockFenced = true;
    audit.record('clock-uncertain', 1, { ...brokerIdentity(), reason: 'clock' });
    generationLost = true;
    server.invalidateAuthorizations('clock-uncertain');
    trunk.closeTrunk('unconfirmed');
    server.releaseAllLeases();
    server.refreshConnState();
  }
  // §4: a matching stop at or before the last release, or with the latch
  // cleared, was lifted, even while another stop holds the site. Its retry
  // never answers 200 again. Two stops after one release are both current.
  function classifyOrder(receipt: NonNullable<ReturnType<NonNullable<typeof controlState.receipt>>>, revokeKey: boolean,
    snap: ReturnType<typeof controlState.snapshot>): 'order-conflict' | 'order-lifted' | undefined {
    if (receipt.operation !== 'killed' || Boolean(receipt.revoked?.length) !== revokeKey) return 'order-conflict';
    const releasedThrough = controlState.stopHistory?.().releasedThrough ?? 0n;
    if (!snap.killed || (/^(0|[1-9][0-9]{0,18})$/u.test(receipt.generation) && BigInt(receipt.generation) <= releasedThrough)) {
      return 'order-lifted';
    }
    return undefined;
  }
  // The last generation this broker handled, independent of which query
  // populated the store. Recovery reads and CAS reloads can beat the heartbeat.
  let lastDiscovered = controlState.snapshot();
  function discover(source: 'local' | DurableControlRow) {
    const before = lastDiscovered;
    const snap = controlState.snapshot();
    lastDiscovered = snap;
    if (snap.persisted) brokerGeneration.adoptStateGeneration(snap.stateGeneration);
    if (source === 'local') {
      // A background retry can commit between heartbeats. The pages that
      // saw the local fence need its durable generation immediately.
      if (!before.persisted && snap.persisted) server.refreshConnState();
      return;
    }
    if (!before.killed && snap.killed) {
      // A site stop closes silently, even when committed by another broker.
      void trunk.killAll({ reason: 'killed', persist: false, orderId: snap.orderId,
        revokeKey: controlState.isKeyRevoked(trunk.keyFingerprint) }).catch(() => undefined);
    }
    const revoked = snap.revokedNodeFingerprints.length !== before.revokedNodeFingerprints.length;
    const added = (!before.killed && snap.killed) || (!before.quarantined && snap.quarantined);
    // Only a permit can lower a durable latch. Its committed row can arrive
    // while the guarded local union still shows the old latch. A restriction
    // in addition to that CAS advances the generation at least twice.
    const permit = snap.stateGeneration === before.stateGeneration + 1 &&
      Number(source.state_generation) === snap.stateGeneration &&
      Number(source.broker_generation) === before.brokerGeneration && source.boot_id === before.bootId &&
      ((before.killed && source.killed === false) || (before.quarantined && source.quarantined === false));
    if (added || revoked || (snap.mode !== 'active' && !permit && snap.stateGeneration > before.stateGeneration)) {
      server.invalidateAuthorizations('durable-restriction-discovered');
      server.releaseAllLeases();
      server.refreshConnState();
    }
  }
  const brokerGeneration = deps.brokerGeneration ?? own(createBrokerGeneration({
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
        audit.record('broker-superseded', 1, { ...brokerIdentity(), reason: 'superseded' });
        server.invalidateAuthorizations('superseded');
        server.releaseAllLeases();
        trunk.closeTrunk('superseded');
        host.closeBrowsers(1001);
        deps.onSuperseded?.();
      },
      onGenerationLost: (reason) => {
        if (generationLost || superseded) return;
        generationLost = true;
        audit.record('broker-generation-unconfirmed', 1, { ...brokerIdentity(), reason });
        server.invalidateAuthorizations('generation-unconfirmed');
        trunk.closeTrunk('unconfirmed');
        server.closeTrunk();
      },
      onAuthorityExpired: (info) => {
        // Silence revokes all local authority. Only a timely conditional
        // heartbeat can reopen this boot. A takeover fences it permanently
        // while the successor waits out its predecessor barrier.
        audit.record('broker-authority-expired', 1, { ...brokerIdentity(), reason: info.reason });
        server.invalidateAuthorizations('authority-expired');
        server.releaseAllLeases();
        // Single hard-expiry close path: when the timebox ceiling itself is
        // reached (the watchdog's utcUpper bound), the trunk sends the
        // enrol.lifecycle notice and closes 1008 — the generic close would
        // drop the notice.
        // m3-r2 + fix4: the watchdog always classifies (checkAuthority
        // passes info.hardExpiry on its only call path) — the clock
        // fallback is dead code, and a non-hard loss inside the final
        // bound window is not upgraded.
        const hardExpiry = info.hardExpiry;
        if (hardExpiry) {
          trunk.enforceHardExpiry();
        } else {
          generationLost = true;
          trunk.closeTrunk('unconfirmed');
        }
        server.refreshConnState();
      },
      needsReconfirmation: () => clockFenced || server.needsReconfirmation(),
      onHeartbeatRow: (row, reconfirmed, restored) => {
        // The socket can run before the first sweep after waking up.
        checkClock(reconfirmed);
        // §4.3.9: merge the full durable row. A restrictive transition written
        // by another broker immediately invalidates authorization, stops
        // renewals, releases leases and republishes conn.state.
        controlState.mergeRow?.(row);
        discover(row);
        const snap = controlState.snapshot();
        // A browser may have connected between a rejected query and the
        // next heartbeat, before the lease watchdog fired.
        const resumed = (generationLost || restored) && generationConfirmed();
        if (resumed) generationLost = false;
        if (snap.killed || snap.quarantined) {
          server.releaseAllLeases();
          server.refreshConnState();
          return;
        }
        // After a successful heartbeat, renew native authority on every live
        // link — only once the predecessor barrier completed and the
        // request-anchored window is still valid.
        const st = brokerGeneration.state();
        if (server.isAuditHealthy() && generationConfirmed() && brokerGeneration.barrierComplete() &&
            st.brokerGeneration !== null && st.bootId !== null && st.authorityExpiresAtMs !== null) {
          if (resumed) server.refreshConnState();
          trunk.renewAuthority({
            brokerGeneration: st.brokerGeneration,
            bootId: st.bootId,
            stateGeneration: st.stateGeneration,
            trunkId: '',
            authorityExpiresAtMs: st.authorityExpiresAtMs,
          });
          if (reconfirmed && generationConfirmed()) server.reconfirmObservations();
        }
      },
      onBarrierComplete: () => {
        audit.record('predecessor-barrier-complete');
        server.refreshConnState();
      },
    },
  }));
  controlState.observeChanges?.(discover);
  function brokerIdentity() {
    const { brokerGeneration: generation, bootId } = brokerGeneration.state();
    return generation !== null && bootId !== null ? { brokerGeneration: generation, bootId } : undefined;
  }
  const reconciler = deps.reconciler ?? own(createAuditReconciler({
    connectionString: dbConnectionString,
    log,
  }));
  /** `false` while the generation is unconfirmed or this broker was superseded. */
  const generationConfirmed = () => !stopped && !pending && !superseded && !clockFenced &&
    brokerGeneration.isConfirmed() && brokerGeneration.authorityValid();

  const app = new Hono();
  app.onError(() => new Response(null, { status: 500 }));
  const sessionUnverified = async (request: Request) =>
    (await siteLogin.readOwnerSessionForRestriction(request))?.status === 'unverified';
  app.use('*', async (context, next) => {
    const { method, path, raw } = context.req;
    if (method === 'GET' && path === '/auth/session') {
      const result = await siteLogin.readOwnerSessionForRestriction(raw);
      if (result?.status !== 'unverified') return next();
      // The existing shell checks expiry in the payload shape, displays
      // the email and keys its pending stop order by owner and tenant.
      const { userId, email, tenantId, expiresAt } = result.session;
      return context.json({ userId, email, tenantId, expiresAt, verified: false }, 200, {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
    }
    // Only the exact shell, sign-out and Stop are available before the claim
    // or during an outage. Their handlers still check the sealed cookie.
    const shell = method === 'GET' && (path === '/' ||
      (path.startsWith('/assets/') && extname(path).toLowerCase() !== '.html'));
    const restrictive = method === 'POST' && (path === killPath || path === '/auth/logout');
    if (!shell && !restrictive && (pending || await sessionUnverified(raw))) {
      const headers = { 'Cache-Control': 'no-store', 'Retry-After': '2' };
      if (method === 'POST' && /^\/api\/v1\/chat\/sessions\/[^/]+\/answers$/.test(path)) {
        return context.json({ reason: 'unavailable' }, 503, headers);
      }
      // The phone panel reads the code: this request never left the site.
      if (method === 'POST' && path === '/api/v1/phone') return context.json({ code: 'unavailable' }, 503, headers);
      return new Response(null, { status: 503, headers });
    }
    return next();
  });
  const csp = buildContentSecurityPolicy(config.base.publicOrigin);
  let server!: ReturnType<typeof createRemoteServer>;

  const enrollment = dbConnectionString && liveAuth
    ? own(createEnrollmentStore(config, dbConnectionString, auditSink, () => clock.now(), log,
      refreshNonceKey,
      () => generationConfirmed() && brokerGeneration.barrierComplete() && server.isAuditHealthy() &&
        !controlState.pendingRestrictive(),
      // Committed and pending local bans refuse even when the control row is gone.
      fingerprint => controlState.isKeyRevoked(fingerprint))) : undefined;
  const workspaceAuthority = dbConnectionString && !deps.verifyWorkspace
    ? own(createWorkspaceAuthority({ connectionString: dbConnectionString, log })) : undefined;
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
    brokerIdentity,
    generationConfirmed: () => generationConfirmed() && server.isAuditHealthy(),
    clockQualified,
    // A workstation asks whether its previous link is closed instead of waiting it out.
    // REMOTE_TRUNK_LINK_QUERY=off turns the offer off at the next boot, same image.
    linkQuery: config.base.trunkLinkQuery,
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

  own({ close: async () => { trunk.close(); } });

  const siteLogin = createSiteLoginAdapter({
    backend: deps.siteLoginBackend ?? liveAuth?.backend,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    meshId: config.base.meshId,
    tenantId: config.tenantId,
    ownerUserId: config.ownerUserId,
    audit,
    // The live backend already runs the library's verified logout hook.
    onLogout: liveAuth ? undefined : (siteSessionId, expiresAt) => server.logout(siteSessionId, expiresAt),
    kill: async ({ orderId, revokeKey, siteSessionId }): Promise<KillWireResult> => {
      const prior = controlState.receipt?.(orderId);
      let workstationAcked = false;
      // A known order is classified before any repeat effect. A positive answer
      // needs the committed history first: another broker or a permit may have
      // released it. An unknown order is fenced at once, never after a read.
      let confirmed = true;
      if (prior && classifyOrder(prior, revokeKey, controlState.snapshot()) === undefined) {
        confirmed = await controlState.refresh().catch(() => false);
      }
      if (!prior) {
        void stepUpCeremony.revokeStepUpAuthorizations(siteSessionId).catch(() => undefined);
        // Fence the workstation before releasing leases or ending any browser.
        const kill = trunk.killAll({ reason: 'owner-kill', orderId, revokeKey });
        server.killAll();
        const ack = await withKillDeadline(kill, killDeadlineMs, log, revokeKey ? () => trunk.killAckSnapshot(orderId) : undefined);
        workstationAcked = ack.ackedByWorkstation;
        host.closeBrowsers(1000);
      }
      const snap = controlState.snapshot();
      const receipt = controlState.receipt?.(orderId);
      const code = receipt ? classifyOrder(receipt, revokeKey, snap) : undefined;
      const history = controlState.stopHistory?.() ?? { consistent: true };
      const persisted = !!receipt && !code && confirmed && history.consistent && snap.persisted;
      // Both sides can commit the order. Only the current broker can
      // acknowledge enforcement after the predecessor lease has expired.
      const owner = brokerIdentity();
      const enforced = persisted && !superseded && brokerGeneration.barrierComplete() && !!owner &&
        (snap.bootId === null || (owner.bootId === snap.bootId && owner.brokerGeneration === snap.brokerGeneration));
      return {
        fenced: snap.killed, persisted, enforced, ...(revokeKey && { workstationAcked }), ...(code && { code }),
        stateGeneration: String(snap.stateGeneration),
      };
    },
  });

  const accepting = () => activated && !stopped && server.isAccepting() && !superseded;
  const controlReady = () => generationConfirmed() && brokerGeneration.barrierComplete() &&
    controlState.isOperational() && !controlState.pendingRestrictive() &&
    !controlState.isKeyRevoked(trunk.keyFingerprint) && server.isAuditHealthy();
  const authReady = () => {
    if (clock.now() >= config.v1ExpiresAtMs) return false;
    const login = siteLogin.isAvailable();
    const proof = stepUpGate.isAvailable?.() ?? true;
    if (typeof login === 'boolean' && typeof proof === 'boolean') return login && proof;
    // state() is synchronous. Reject asynchronous qualification adapters consistently.
    void Promise.allSettled([login, proof]);
    return false;
  };
  const health = createRemoteHealth(config.base, {
    authority: {
      bindingCompatible: (binding) =>
        binding.meshId === config.base.meshId && binding.endpoint === config.base.endpoint,
      // Review #9: fail closed (503) when timebox expired or placeholder auth/step-up backends are active.
      isReady: authReady,
    },
    database: {
      // Review #8: verify real table presence via to_regclass(), not SELECT 1.
      schemaCompatible: async () => {
        const [jtiOk, ctlOk, enrollmentOk, workspacesOk, revocationOk] = await Promise.all([
          Promise.resolve(jtiStore.schemaCompatible ? jtiStore.schemaCompatible() : jtiStore.isReady()),
          Promise.resolve(controlState.schemaCompatible()),
          enrollment?.schemaCompatible() ?? true,
          workspaceAuthority?.schemaCompatible() ?? true,
          revocationPgStore?.schemaCompatible() ?? true,
        ]);
        return jtiOk === true && ctlOk === true && enrollmentOk === true && workspacesOk === true &&
          revocationOk === true;
      },
      isReady: async () => {
        const [jtiOk, ctlOk, revocationOk] = await Promise.all([
          Promise.resolve(jtiStore.isReady()),
          Promise.resolve(controlState.isReady()),
          revocationPgStore?.isReady() ?? true,
        ]);
        return jtiOk === true && ctlOk === true && revocationOk === true;
      },
    },
    audit: {
      // A privilege check alone cannot reopen a failed writer.
      isReady: async () => {
        if (auditSink instanceof AuditHttpSink) return false;
        if (!await server.probeAudit()) return false;
        return (await auditSink.isReady()) === true && server.isAuditHealthy();
      },
    },
    broker: {
      isAccepting: accepting,
      isControlReady: controlReady,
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
    try { pgOk = !pending && await controlState.isReady() && await health.schemaCompatible(); } catch { pgOk = false; }
    // Mirror the audit check: a non-probing HTTP sink is never "up".
    try {
      auditOk = !pending && !(auditSink instanceof AuditHttpSink) && server.isAuditHealthy() && (await auditSink.isReady()) === true;
    } catch { auditOk = false; }
    const latches = [
      ...(snap.killed ? ['killed'] as const : []),
      ...(snap.quarantined ? ['quarantined'] as const : []),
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

  const host = own(bind({
    app,
    active: () => activated && !stopped,
    pending: () => pending,
    sessionUnverified,
    audit,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    meshId: config.base.meshId,
    tenantId: config.tenantId,
    trunk,
    health: (request) => health.probe(request),
    host: deps.host,
    log,
  }));

  if (enrollment && liveAuth) {
    mountEnrollment(app, enrollment, config.base.publicOrigin, siteLogin, liveAuth, stepUpGate, clientProfile, config.base.profile);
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
    isGenerationConfirmed: () => generationConfirmed() && server.isAuditHealthy(),
    barrierComplete: () => brokerGeneration.barrierComplete(),
    authorityValid: () => brokerGeneration.authorityValid(),
    authorityExpiresAtMs: () => brokerGeneration.state().authorityExpiresAtMs,
    clockQualified: () => clockQualified(),
    brokerCaller: brokerIdentity,
    verifyOwnerSession: (request) => siteLogin.verifyOwnerSession(request),
    clock,
    auditTimeoutMs: deps.auditTimeoutMs,
  });

  // Without an authority every workspace is refused: never an open catalogue.
  const verifyWorkspace: WorkspaceVerifier = deps.verifyWorkspace ?? workspaceAuthority?.verify ?? (async () => null);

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
    personalWorkspace: enrollment?.personalWorkspace,
    isGenerationConfirmed: () => generationConfirmed(),
    isSuperseded: () => superseded,
    clockQualified,
    authorityValid: () => brokerGeneration.authorityValid(),
    authorityExpiresAtMs: () => brokerGeneration.state().authorityExpiresAtMs,
    barrierComplete: () => brokerGeneration.barrierComplete(),
    brokerIdentity,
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

  const chat = {
    origin: config.base.publicOrigin,
    views: server.chatViews,
    verifyOwnerSession: siteLogin.verifyOwnerSession,
    resolveChatView: server.resolveChatView,
  };
  mountPhone(app, { ...chat, phone: server.phone });
  mountChatCommands(app, { ...chat, submit: server.submitChat });
  mountChatFiles(app, { ...chat, upload: server.uploadChatFile });
  mountChatRoutes(app, {
    ...chat,
    now: () => clock.now(),
    receipts: server.chatReceipts,
    start: server.startChat,
    stream: reader => chatStream(reader, clock),
  });

  mountStaticUi(app, config.uiDistDir, config.base.publicOrigin, siteLogin, !!liveAuth);

  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let purgeTimer: ReturnType<typeof setInterval> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<void> | undefined;
  let retryClaim: ReturnType<typeof setTimeout> | undefined;

  async function claimGeneration(delay = 250): Promise<void> {
    const initialized = !enrollment || await enrollment.initialize().then(() => true, () => false);
    if (stopped || superseded) return;
    const claim = initialized && await brokerGeneration.claim();
    if (stopped || superseded) return;
    if (!claim || claim.kind === 'unavailable') {
      log(!initialized ? 'Remote enrollment database unavailable. Retrying startup.' :
        'Remote control state missing or unreachable. Check PostgreSQL and restore missing state. Retrying claim.');
      retryClaim = setTimeout(() => { void claimGeneration(Math.min(5_000, delay * 2)); }, delay);
      retryClaim.unref();
      return;
    }
    // The claim hook has merged the full row, including any pending stops.
    pending = false;
    brokerGeneration.start();
    reconciler.start(() => brokerGeneration.barrierComplete() ? brokerIdentity() : undefined);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(retryClaim);
    clearInterval(pruneTimer);
    clearInterval(purgeTimer);
    clearInterval(sweepTimer);
    host.stopAccepting();
    if (activated) server.invalidateAuthorizations('drain');
  }

  function close() {
    stop();
    return closing ??= shutdown();
  }

  async function shutdown() {
    let reported: Promise<void> | undefined;
    const report = (outcome: 'applied' | 'refused' | 'uncertain', reason?: string) => {
      if (reported) return reported;
      // Keep the reason available even when the audit database itself is down.
      if (reason) log(`Remote clean-stop ${outcome} (${reason})`);
      reported = audit.record('clean-stop', 1, { outcome, reason });
      return reported;
    };
    let deadline: ReturnType<typeof setTimeout>;
    // Preserve normal shutdown order. If a closer stalls, the deadline starts
    // all remaining releases, without invoking any closer twice.
    const remaining = [reconciler, enrollment, workspaceAuthority, auditSink, jtiStore, revocationPgStore, controlState, brokerGeneration];
    async function release() {
      reconciler.stop();
      let failed = false;
      while (remaining.length) {
        try { await remaining.shift()?.close?.(); } catch { failed = true; }
      }
      if (failed) throw Error('Remote resource shutdown failed');
    }
    async function drain() {
      try {
        if (!activated) {
          trunk.close();
          await host.close();
          return;
        }
        const controls = host.finishControls();
        if (controls) await controls;
        await server.drain();
        trunk.close();
        const flushed = await controlState.flushPending().catch(() => false);
        await host.close();
        brokerGeneration.stop();
        // Never mark a pending or ambiguous restrictive write as clean.
        if (superseded) await report('refused', 'superseded');
        else if (brokerGeneration.state().brokerGeneration === null) await report('refused', 'generation-unclaimed');
        else if (controlState.pendingRestrictive()) await report('refused', 'pending-restriction');
        else if (!flushed) await report('uncertain', 'flush-unconfirmed');
        else if (!reported) {
          const marked = await brokerGeneration.markCleanStop().catch(() => false);
          if (marked) await report('applied');
          else await report('uncertain', 'marker-unconfirmed');
        }
      } catch (error) {
        brokerGeneration.stop();
        await host.close().catch(() => undefined);
        await report('uncertain', 'drain-failed');
        throw error;
      } finally {
        await release();
      }
    }
    const timeout = new Promise<boolean>(resolve => {
      deadline = setTimeout(() => resolve(true), shutdownTimeoutMs - 1_000);
    });
    try {
      if (!await Promise.race([drain().then(() => false), timeout])) return;
    } finally {
      clearTimeout(deadline!);
    }

    // Take ownership before the stalled drain can resume. Reserve part of
    // the final second for flushing the receipt and part for pool shutdown.
    const pendingReleases = remaining.splice(0);
    const receipt = report('uncertain', 'drain-timeout');
    brokerGeneration.stop();
    reconciler.stop();
    async function bounded(work: Promise<unknown>) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, 400); })]);
      } finally {
        clearTimeout(timer);
      }
    }
    const writes = bounded(receipt.catch(() => undefined));
    const releases = Promise.allSettled([host.close(), ...pendingReleases.map(async resource => {
      if (resource === auditSink) await writes;
      await resource?.close?.();
    })]);
    await writes;
    await bounded(releases);
    throw Error('Remote drain timed out');
  }

  return {
    config, host, trunk, audit, controlState, stop, close,
    state(): 'serving' | 'locked' | 'unavailable' {
      // The live login and proof adapters both expose synchronous availability.
      if (!accepting() || authReady() !== true) return 'unavailable';
      return controlReady() ? 'serving' : 'locked';
    },
    activate() {
      if (activated || stopped) return;
      activated = true;
      void claimGeneration();
      void server.probeAudit();
      if (jtiStore.pruneExpired) {
        pruneTimer = setInterval(() => {
          void jtiStore.pruneExpired?.().catch(() => undefined);
        }, pruneIntervalMs);
        pruneTimer.unref();
      }
      if (revocationPgStore) {
        // Host maintenance: drop revocations past the cookie expiry
        // (minus the bounded clock skew) so the table stays bounded.
        // A failed purge only delays cleanup; reads fail closed on
        // their own store errors.
        const purgeStore = revocationPgStore;
        const purgeRevocations = () => {
          void purgeStore.purgeExpired(clock.now())
            .catch(() => log('Remote session-revocation purge failed'));
        };
        purgeRevocations();
        purgeTimer = setInterval(purgeRevocations, revocationPurgeIntervalMs);
        purgeTimer.unref();
      }
      // §4.3.2: the 1 s active deadline sweep, second line behind per-lease
      // timers — plus the clock-continuity check: clock uncertainty fences the
      // data plane and invalidates grants and pending ceremonies.
      sweepTimer = setInterval(() => {
        if (!pending) checkClock();
        server.sweep();
        trunk.sweep();
        // A latched owner cannot take control to trigger a health check.
        // Probe independently, even when no client is connected.
        if (!server.isAuditHealthy()) void server.probeAudit();
      }, 1_000);
      sweepTimer.unref();
    },
  };
}

const sharedKeys = ['readCredential', 'log', 'onSuperseded'];
const serviceKeys = new Set(['runtime', ...sharedKeys]);
const standaloneKeys = new Set(['useLiveAuth', ...sharedKeys]);

export function createRemoteService(options: RemoteOptions, dependencies: RemoteDependencies) {
  if (!dependencies?.runtime) throw new Error('Remote module requires a Cluster Mesh runtime');
  if (Object.keys(dependencies).some(key => !serviceKeys.has(key))) throw Error('Unsupported Remote dependency');
  const { runtime, readCredential, log, onSuperseded } = dependencies;
  const broker = prepareRemote(options, { readCredential, log, onSuperseded, useLiveAuth: true },
    input => createRemoteBinding(input, runtime));
  const { ports } = dedicatedAuthority({
    origin: options.base.publicOrigin, meshId: options.base.meshId, tenantId: options.tenantId,
  });
  return {
    module: broker.host.module, probe: broker.host.probe,
    authority: { context: ports.context, receiptPort: ports.receipts },
    state: broker.state, activate: broker.activate, stop: broker.stop, close: broker.close,
  };
}

export const createRemoteModule = createRemoteService;

export function createMondayRemoteRuntime(
  config: MondayServerConfig,
  deps: MondayRuntimeDeps = {},
): MondayRemoteRuntime {
  if (config.base.profile !== 'qualification') {
    if (deps.useLiveAuth === false || Object.keys(deps).some(key => !standaloneKeys.has(key))) {
      throw Error('Remote test dependencies require the qualification profile');
    }
    deps = { readCredential: deps.readCredential, log: deps.log, onSuperseded: deps.onSuperseded, useLiveAuth: true };
  }
  const { activate, state, host, trunk, audit, controlState, close } = prepareRemote(config, deps, createRemoteMeshHost);
  return {
    config, host, trunk, audit, controlState, state, stop: close,
    async start() {
      try {
        const healthPort = await host.listenHealth(config.healthPort);
        const publicPort = await host.listenPublic(config.publicPort);
        activate();
        return { publicPort, healthPort };
      } catch (error) {
        await close().catch(() => undefined);
        throw error;
      }
    },
  };
}

export async function stopStandalone(runtime: Pick<MondayRemoteRuntime, 'stop'>, superseded: () => boolean) {
  try {
    await runtime.stop();
    return superseded() ? 1 : 0;
  } catch {
    return 1;
  }
}

async function runCli(): Promise<void> {
  const config = parseRemoteOptions(process.env);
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
    void stopStandalone(runtime, () => superseded).then(code => {
      clearTimeout(hardStop);
      process.exit(code);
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
