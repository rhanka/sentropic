import {
  AccountTransportAcquireError,
  InMemoryAccountTransportCoordinator,
  type AccountTransportAccount,
  type AccountTransportAcquireInput,
  type AccountTransportAcquisition,
} from '../account-transports.js';
import type {
  AccountPublic,
  CompletedEnrollment,
  CompleteEnrollmentInput,
  CredentialEnvelope,
  EnrollmentCompletion,
  EnrollmentProvider,
  EnrollmentSession,
  PreparedCredential,
  RefreshInput,
  StartEnrollmentInput,
} from '../enrollment/contracts.js';
import { MUSE_DIRECT_BILLING_TYPE } from '../enrollment/muse.js';
import { ClaudeRefreshPreparationError } from '../enrollment/claude-code.js';
import { MusePostRotationError } from '../enrollment/muse-code.js';
import type { ConfigResolver, KeyringAdapter } from './facade.js';
import { listModelProfilesByProvider } from '../catalog.js';
import { RETIRED_ROUTING_MODEL_IDS } from '../routing-targets.js';
import type { LlmMesh } from '../mesh.js';
import {
  isDeviceFlowSeatAccount,
  isExternalSeatAccount,
  isExternalSeatUnavailable,
  markExternalSeatAuthority,
  readExternalSeatAuthority,
  throwExternalSeatUnavailable,
} from './external-seat-authority.js';
import {
  classifyTransition,
  validateSeatBundle,
  type SeatBundleV1,
  type SeatCli,
} from '../enrollment/seat-bundle.js';
import {
  validateSeatOnboarding,
  type SeatOnboardingV1,
} from '../enrollment/seat-onboarding.js';
import type { ProviderId } from '../providers.js';
import type {
  AccountDirectoryPort, EligibleAccountDescriptor, PlannedRouteTarget,
  PreparedRouteAttempt, RouteFailureClassification,
} from '../routing-contracts.js';
import {
  AccountRecoveryError, type AccountRecoveryFailureKind,
} from '../route-account-failure.js';
import {
  sanitizeCustodianRefreshPolicy,
  shouldRefreshProactively,
  type CustodianAccountReport,
  type CustodianRefreshPolicy,
  type CustodianRefreshReport,
} from './custodian-refresh.js';
import type { ReauthAlertEvent, ReauthAlertReason, ReauthAlertSink } from './reauth-alert.js';

export interface LocalAccountTransportServiceOptions {
  /** Injected clock (ms); defaults to Date.now. Tests pin it. */
  now?: () => number;
  /** Reauth alert sink (D4); never called with secrets. Defaults to no-op. */
  reauthAlert?: ReauthAlertSink;
  /** Proactive refresh skew policy; defaults to 25 % TTL / 10 min floor. */
  refreshPolicy?: CustodianRefreshPolicy;
}

type PersistedAccountTransportAccount = Omit<
  AccountTransportAccount,
  'accessToken' | 'refreshToken' | 'expiresAt'
>;

interface AccountPublicRecord extends AccountPublic {
  account: PersistedAccountTransportAccount;
  removalBarrierRef?: string;
}

interface DirectGrantSnapshot {
  publicRaw: string;
  envelopeRaw: string;
}

interface AccountRemovalTombstone {
  v: 1;
  accountId: string;
  ownerScopeRef: string;
  removedAt: string;
}

interface AccountOwnerClaim {
  v: 1;
  accountId: string;
  ownerScopeRef: string;
}

export type SeatExportUnavailableReason =
  | 'not-a-seat'
  | 'record-missing'
  | 'lineage-mismatch'
  | 'owner-mismatch'
  | 'record-invalid';

/**
 * A refresh failure that must NOT flip the account: the grant was provably
 * not consumed (an explicit 429/5xx token-endpoint response, or a typed local
 * preparation failure before any provider request), so a retry is safe.
 * Extends {@link AccountTransportAcquireError} so `acquire()` callers keep
 * their handling unchanged.
 */
export class RefreshDeferredError extends AccountTransportAcquireError {
  constructor() {
    super('Token refresh deferred; retry later', 'no_active_account');
  }
}

// An explicit revocation marker always wins: the grant is dead, retrying is
// pointless and rotating again could harm the grant family.
const DEFINITIVE_REFRESH_FAILURE =
  /invalid_grant|invalidated|revoked|deleted|disabled|unauthorized_client|invalid or missing refresh token/i;
// Only an explicit token-endpoint error response proves the grant was NOT
// consumed: HTTP 429/5xx with a response, in either provider shape (the
// `(status)` form or Claude's `HTTP <status>` form). Transport signals with
// no response (network, timeout, reset, abort, `fetch failed`) prove nothing:
// the server may have rotated the grant before the socket died. They stay
// fail-closed toward reauth, as do post-rotation failures (typed
// `MusePostRotationError`) and any other 4xx or unknown shape.
const EXPLICIT_RETRYABLE_STATUS =
  /\(\s*(429|5\d\d)\s*\)|\bHTTP\s+(429|5\d\d)\b|\b429\b/i;

type RefreshFailureKind = 'reauth' | 'retry';

function classifyRefreshFailure(error: unknown): RefreshFailureKind {
  if (error instanceof MusePostRotationError) return 'reauth';
  const message = error instanceof Error ? error.message : String(error);
  if (DEFINITIVE_REFRESH_FAILURE.test(message)) return 'reauth';
  if (EXPLICIT_RETRYABLE_STATUS.test(message)) return 'retry';
  return 'reauth';
}

/** Typed refusal for exportSeatBundle; the code is `seat-export-unavailable:<reason>`. */
export class SeatExportUnavailableError extends Error {
  readonly code: string;

  constructor(reason: SeatExportUnavailableReason, detail: string) {
    super(`seat-export-unavailable:${reason}; ${detail}`);
    this.name = 'SeatExportUnavailableError';
    this.code = `seat-export-unavailable:${reason}`;
  }
}

/** Versioned seat record persisted beside the envelope/public pair (design §6 item 1). */
export interface StoredSeatRecord {
  version: 1;
  bundle: SeatBundleV1;
  onboarding: SeatOnboardingV1 | null;
  storedAt: string;
}

export interface SeatExport {
  bundle: SeatBundleV1;
  onboarding: SeatOnboardingV1 | null;
}

interface ClaudeEnrollmentSession {
  ownerScope: string;
  expiresAt: number;
  completing: boolean;
  timer: ReturnType<typeof setTimeout>;
}

// Cloud Code does not currently return a per-account model inventory during
// enrollment. Advertise only the model proven executable by the live transport
// contract; explicit account.modelIds may override this after provider evidence.
const VERIFIED_CLOUD_CODE_MODEL_IDS = [
  'gemini-3.1-flash-lite',
  'claude-opus-4-6-thinking',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-helium',
  'gemini-4-neon',
  'gemini-3.1-pro',
] as const;

const supportedModelIdsForAccount = (
  account: AccountTransportAccount,
): readonly string[] => {
  if (account.modelIds?.length) return account.modelIds;
  if (account.transportProviderId === 'cloud-code') {
    return VERIFIED_CLOUD_CODE_MODEL_IDS;
  }
  return listModelProfilesByProvider(account.targetProviderId as ProviderId)
    .map((profile) => profile.modelId)
    .filter((modelId) => !RETIRED_ROUTING_MODEL_IDS.has(modelId));
};

// Poll-completing enrollment providers map to the serving transport pair
// (target, transport) their minted credentials authenticate: codex device
// flow serves openai/codex; the Mistral Vibe sign-in serves mistral/mistral-vibe.
const POLL_ENROLLMENT_SERVING_IDS: Readonly<Record<string, readonly [string, string]>> = {
  codex: ['openai', 'codex'],
  'mistral-vibe': ['mistral', 'mistral-vibe'],
};

class ExternalCredentialConflictError extends Error {
  constructor() {
    super('Account credential updated concurrently in keyring');
    this.name = 'ExternalCredentialConflictError';
  }
}

export class LocalAccountTransportService {
  private static readonly accountIndexKey = 'sentropic-llm-mesh:accounts:index';
  private readonly coordinator: InMemoryAccountTransportCoordinator;
  private readonly accountsMap = new Map<string, AccountTransportAccount>();
  private readonly credentialVersions = new Map<string, string>();
  private readonly refreshInFlight = new Map<string, Promise<PreparedCredential>>();
  private readonly directOperations = new Map<string, Promise<unknown>>();
  private readonly publicWrites = new Map<string, Promise<void>>();
  private readonly persistedPublicRaw = new Map<string, string>();
  private readonly persistedEnvelopeRaw = new Map<string, string>();
  private readonly attemptedFenceRaw = new Map<string, string>();
  private readonly accountRemovalBarrierRefs = new Map<string, string>();
  private readonly claimedOwnerScopes = new Map<string, string>();
  /** enrollmentId → providerId, so poll completion reaches the owning provider. */
  private readonly enrollmentProviders = new Map<string, string>();
  /**
   * Sealed device-flow grant tokens (Meta `dca_token`) per muse-code seat.
   * Memory-only mirror of the envelope field: never written to the public
   * record, never logged. Repopulated on restore from the sealed envelope.
   */
  private readonly museDeviceGrants = new Map<string, string>();
  /**
   * Last credential issuance per account (enrollment, restore, or refresh).
   * The proactive window is derived from this issuance age, never from the
   * enrollment age: a refreshed credential restarts its own TTL.
   */
  private readonly credentialIssuedAtMs = new Map<string, number>();
  private readonly pendingClaudeAccounts = new Set<string>();
  private claudePersistenceTail: Promise<void> = Promise.resolve();
  private readonly claudeSessions = new Map<string, ClaudeEnrollmentSession>();
  private routeAttemptSequence = 0;
  /** Account ids already alerted for their current reauth_required epoch. */
  private readonly alertedReauth = new Set<string>();
  /** Account ids already warned about an upcoming no-grant expiry (once per enrollment). */
  private readonly warnedExpiringNoGrant = new Set<string>();
  private custodianTimer: ReturnType<typeof setTimeout> | null = null;
  private custodianTickInFlight = false;
  private custodianLoopGeneration = 0;
  private readonly serviceOptions: LocalAccountTransportServiceOptions;

  constructor(
    private readonly keyring: KeyringAdapter,
    private readonly providers: Map<string, EnrollmentProvider>,
    private readonly configResolver: ConfigResolver,
    private readonly legacyAccountOwnerScopeRef?: string,
    options?: LocalAccountTransportServiceOptions,
  ) {
    this.coordinator = new InMemoryAccountTransportCoordinator();
    this.serviceOptions = options ?? {};
  }

  private nowMs(): number {
    return this.serviceOptions.now?.() ?? Date.now();
  }

  // ── Enrollment (called via facade by h2a CLI) ──────────────────────────
  async enroll(providerId: string, input: StartEnrollmentInput): Promise<EnrollmentSession> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Enrollment provider '${providerId}' not registered`);
    }
    if (providerId !== 'claude-code') {
      const session = await provider.start(input);
      if (provider.pollForCompletion) this.enrollmentProviders.set(session.enrollmentId, providerId);
      return session;
    }
    const ownerScope = this.requireOwnerScope(input.ownerScope);
    const session = await provider.start({ ...input, ownerScope });
    const expiresAt = Date.parse(session.expiresAt);
    const timer = setTimeout(() => { void this.cancel(session.enrollmentId); }, Math.max(0, expiresAt - Date.now()));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.claudeSessions.set(session.enrollmentId, { ownerScope, expiresAt, completing: false, timer });
    return session;
  }

  async completeClaudeEnrollment(enrollmentId: string, code: string,
    ownerScopeRef: string): Promise<EnrollmentCompletion> {
    const owner = this.requireOwnerScope(ownerScopeRef);
    const session = this.claudeSessions.get(enrollmentId);
    const provider = this.providers.get('claude-code');
    if (!provider || !session || session.ownerScope !== owner || session.completing) {
      throw new Error('Claude enrollment session unavailable for owner');
    }
    session.completing = true;
    const assertCurrent = () => {
      if (this.claudeSessions.get(enrollmentId) !== session || Date.now() >= session.expiresAt) {
        throw new Error('Claude enrollment cancelled or expired');
      }
    };
    try {
      assertCurrent();
      const credential = await provider.complete({ enrollmentId, code });
      assertCurrent();
      return await this.persistClaudeCompletion(credential, owner, provider, assertCurrent);
    } finally {
      clearTimeout(session.timer);
      this.claudeSessions.delete(enrollmentId);
      await provider.cancel?.(enrollmentId);
    }
  }

  async completeClaudeCredentialImport(credentialJson: string,
    ownerScopeRef: string): Promise<EnrollmentCompletion> {
    const owner = this.requireOwnerScope(ownerScopeRef);
    const provider = this.providers.get('claude-code');
    // Capability stays Claude-local; the common provider contract remains unchanged.
    if (!provider || !('importCredential' in provider) || typeof provider.importCredential !== 'function') {
      throw new Error('Claude credential import unavailable');
    }
    const importer = provider as EnrollmentProvider & {
      importCredential(value: string): Promise<PreparedCredential>;
    };
    const credential = await importer.importCredential(credentialJson);
    return this.persistClaudeCompletion(credential, owner, provider, () => {});
  }

  async waitForCallback(enrollmentId: string): Promise<EnrollmentCompletion> {
    const provider = this.providers.get('cloud-code');
    if (!provider?.waitForCallback) {
      throw new Error("No enrollment provider with 'waitForCallback' registered");
    }
    const res = await provider.waitForCallback(enrollmentId);
    if (res.credential) {
      const removalBarrierRef = await this.removalBarrierForEnrollment(
        res.accountId,
        res.ownerScope,
      );
      const now = new Date().toISOString();
      const account: AccountTransportAccount = {
        accountId: res.accountId,
        ownerScopeRef: res.ownerScope,
        accountLabel: res.label,
        targetProviderId: 'gemini',
        transportProviderId: 'cloud-code',
        accessToken: res.credential.accessToken,
        refreshToken: res.credential.refreshToken,
        expiresAt: res.credential.expiresAt,
        status: 'active',
        enrollmentCompletedAt: now,
        metadata: res.metadata,
      };
      this.registerAccount(
        account,
        res.credential.authClientConfigVersion,
        removalBarrierRef,
      );
      await this.persistCredential(
        {
          accountId: account.accountId,
          accountLabel: res.label,
          providerId: 'cloud-code',
          status: 'active',
          createdAt: now,
          updatedAt: now,
        },
        {
          accountId: account.accountId,
          accessToken: res.credential.accessToken,
          refreshToken: res.credential.refreshToken,
          expiresAt: res.credential.expiresAt,
          authClientConfigVersion: res.credential.authClientConfigVersion,
        },
        account,
      );
    }
    const cloudCodeTier = typeof res.metadata?.cloudCodeTier === 'string'
      ? res.metadata.cloudCodeTier
      : undefined;
    return {
      accountId: res.accountId,
      label: res.label,
      ...(cloudCodeTier ? { cloudCodeTier } : {}),
      ...(cloudCodeTier === 'free-tier' ? {
        warning: {
          code: 'cloud-code-free-tier',
          message: 'Cloud Code enrollment resolved to free-tier; unattended workloads may exhaust quota.',
        },
      } : {}),
    };
  }

  async pollForCompletion(enrollmentId: string): Promise<EnrollmentCompletion> {
    // Route the poll to the provider that owns the session: enroll() records
    // it, and codex stays the fallback for legacy in-flight sessions.
    const providerId = this.enrollmentProviders.get(enrollmentId) ?? 'codex';
    const provider = this.providers.get(providerId);
    if (!provider?.pollForCompletion) {
      throw new Error("No enrollment provider with 'pollForCompletion' registered");
    }
    const [targetProviderId, transportProviderId] =
      POLL_ENROLLMENT_SERVING_IDS[providerId] ?? ['openai', 'codex'];
    let res: CompletedEnrollment;
    try {
      res = await provider.pollForCompletion(enrollmentId);
    } finally {
      this.enrollmentProviders.delete(enrollmentId);
    }
    if (res.credential) {
      const removalBarrierRef = await this.removalBarrierForEnrollment(
        res.accountId,
        res.ownerScope,
      );
      const now = new Date().toISOString();
      // P0-4: Persist credentials obtained via device flow poll into keyring/accounts
      const account: AccountTransportAccount = {
        accountId: res.accountId,
        ownerScopeRef: res.ownerScope,
        accountLabel: res.label,
        targetProviderId,
        transportProviderId,
        accessToken: res.credential.accessToken,
        refreshToken: res.credential.refreshToken,
        expiresAt: res.credential.expiresAt,
        status: 'active',
        enrollmentCompletedAt: now,
        metadata: res.metadata,
      };
      if (res.credential.museDeviceAccessToken) {
        this.museDeviceGrants.set(res.credential.accountId, res.credential.museDeviceAccessToken);
      }
      this.registerAccount(
        account,
        res.credential.authClientConfigVersion,
        removalBarrierRef,
      );
      await this.persistCredential(
        {
          accountId: res.accountId,
          accountLabel: res.label,
          providerId: transportProviderId,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        },
        {
          accountId: res.accountId,
          accessToken: res.credential.accessToken,
          refreshToken: res.credential.refreshToken,
          expiresAt: res.credential.expiresAt,
          authClientConfigVersion: res.credential.authClientConfigVersion,
          ...(res.credential.museDeviceAccessToken ? { museDeviceAccessToken: res.credential.museDeviceAccessToken } : {}),
        },
        account,
      );
    }
    return { accountId: res.accountId, label: res.label };
  }

  // Muse CLI import completion (BR75): no browser or device round-trip —
  // the provider reads the local CLI store via complete(). The caller binds
  // the explicit enrolling ownerScope (never inferred from stored state).
  async completeMuseImport(
    enrollmentId: string,
    code: string,
    ownerScopeRef: string,
  ): Promise<EnrollmentCompletion> {
    const provider = this.providers.get('muse');
    if (!provider) {
      throw new Error("No enrollment provider 'muse' registered");
    }
    const credential = await provider.complete({ enrollmentId, code });
    const label = `Muse (${credential.accountEmail ?? credential.accountId})`;
    const ownerScope = this.requireOwnerScope(ownerScopeRef);
    const removalBarrierRef = await this.removalBarrierForEnrollment(
      credential.accountId,
      ownerScope,
    );
    const now = new Date().toISOString();
    const account: AccountTransportAccount = {
      accountId: credential.accountId,
      ownerScopeRef: ownerScope,
      accountLabel: label,
      targetProviderId: 'muse',
      transportProviderId: 'muse',
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      expiresAt: credential.expiresAt,
      status: 'active',
      enrollmentCompletedAt: now,
      metadata: undefined,
    };
    this.registerAccount(
      account,
      credential.authClientConfigVersion,
      removalBarrierRef,
    );
    await this.persistCredential(
      {
        accountId: account.accountId,
        accountLabel: label,
        providerId: 'muse',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      },
      {
        accountId: account.accountId,
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        expiresAt: credential.expiresAt,
        authClientConfigVersion: credential.authClientConfigVersion,
      },
      account,
    );
    return { accountId: credential.accountId, label };
  }

  // Muse direct-key import (BR75): a raw MUSE_API_KEY enrolled as a
  // pay-as-you-go account — no CLI store, no session round-trip. The
  // account metadata marks billing_type=direct + auth_type=api_key; the raw
  // key lives only in the sealed credential envelope, never in the public
  // record. The caller binds the explicit enrolling ownerScope.
  async completeMuseDirectImport(
    apiKey: string,
    ownerScopeRef: string,
  ): Promise<EnrollmentCompletion> {
    return this.importDirectApiKey('muse', apiKey, ownerScopeRef);
  }

  async importDirectApiKey(
    transport: 'muse' | 'mistral-key',
    apiKey: string,
    ownerScopeRef: string,
    expiresAt?: string,
  ): Promise<EnrollmentCompletion> {
    const provider = this.providers.get(transport);
    if (!provider?.importDirectApiKey) throw new Error('Direct API-key import is unavailable');
    const ownerScope = this.requireOwnerScope(ownerScopeRef);
    const credential = await provider.importDirectApiKey(apiKey, ownerScope);
    if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) throw new Error('Invalid Mistral API key expiry');
    credential.expiresAt = expiresAt ?? credential.expiresAt;
    const targetProviderId = transport === 'muse' ? 'muse' : 'mistral';
    const label = transport === 'muse' ? 'Muse (direct API key)' : 'Mistral (direct API key)';
    const removalBarrierRef = await this.removalBarrierForEnrollment(
      credential.accountId,
      ownerScope,
    );
    const now = new Date().toISOString();
    const account: AccountTransportAccount = {
      accountId: credential.accountId,
      ownerScopeRef: ownerScope,
      accountLabel: label,
      targetProviderId,
      transportProviderId: transport,
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      expiresAt: credential.expiresAt,
      status: 'active',
      enrollmentCompletedAt: now,
      metadata: {
        billing_type: transport === 'muse' ? MUSE_DIRECT_BILLING_TYPE : 'direct',
        auth_type: 'api_key',
      },
    };
    if (removalBarrierRef) this.accountRemovalBarrierRefs.set(account.accountId, removalBarrierRef);
    await this.persistCredential(
      {
        accountId: account.accountId,
        accountLabel: label,
        providerId: transport,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      },
      {
        accountId: account.accountId,
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        expiresAt: credential.expiresAt,
        authClientConfigVersion: credential.authClientConfigVersion,
      },
      account,
    );
    this.registerAccount(account, credential.authClientConfigVersion, removalBarrierRef);
    return { accountId: credential.accountId, label };
  }

  // Muse native device-flow completion (S5, §14.6): the `muse-code`
  // provider polls the Meta device grant, mints a key, and persists the
  // refresh token. Same persistence shape as the CLI import; metadata
  // marks the seat-billed device path. The caller binds the ownerScope.
  async completeMuseDeviceImport(
    enrollmentId: string,
    ownerScopeRef: string,
    maxAttempts = 60,
  ): Promise<EnrollmentCompletion> {
    const provider = this.providers.get('muse-code');
    if (!provider) {
      throw new Error("No enrollment provider 'muse-code' registered");
    }
    // Same CompletedEnrollment shape as the codex device flow
    // (mutualized handling); the caller binds the enrolling ownerScope and
    // rejects a session opened for a different owner.
    if (typeof provider.pollForCompletion !== 'function') {
      throw new Error("Muse enrollment provider does not support device-flow polling");
    }
    const res = await provider.pollForCompletion(enrollmentId, maxAttempts);
    if (!res.credential) {
      throw new Error(`Enrollment session ${enrollmentId} did not resolve a credential`);
    }
    const ownerScope = this.requireOwnerScope(ownerScopeRef);
    if (res.ownerScope !== ownerScope) {
      throw new Error(`Enrollment session ${enrollmentId} was opened for a different owner`);
    }
    const credential = res.credential;
    const label = res.label;
    const removalBarrierRef = await this.removalBarrierForEnrollment(
      credential.accountId,
      ownerScope,
    );
    const now = new Date().toISOString();
    const account: AccountTransportAccount = {
      accountId: credential.accountId,
      ownerScopeRef: ownerScope,
      accountLabel: label,
      targetProviderId: 'muse',
      transportProviderId: 'muse',
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      expiresAt: credential.expiresAt,
      status: 'active',
      enrollmentCompletedAt: now,
      metadata: {
        billing_type: 'seat',
        auth_type: 'device-flow',
      },
    };
    if (credential.museDeviceAccessToken) {
      this.museDeviceGrants.set(credential.accountId, credential.museDeviceAccessToken);
    }
    this.registerAccount(
      account,
      credential.authClientConfigVersion,
      removalBarrierRef,
    );
    await this.persistCredential(
      {
        accountId: account.accountId,
        accountLabel: label,
        providerId: 'muse',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      },
      {
        accountId: account.accountId,
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        expiresAt: credential.expiresAt,
        authClientConfigVersion: credential.authClientConfigVersion,
        ...(credential.museDeviceAccessToken ? { museDeviceAccessToken: credential.museDeviceAccessToken } : {}),
      },
      account,
    );
    return { accountId: credential.accountId, label };
  }

  /**
   * L1 trusted seat-bundle entry: the single mesh path from a custodian
   * consumer projection to a registered, externally marked account. It
   * validates the projection (consumer authority, owner binding, usable
   * access material, required provider expiry), applies the stored
   * lineage transition (idempotent N, refused stale N-1 and new epochs),
   * and persists through the canonical register/persist path so restart
   * restores the same externally marked account. No second registry.
   */
  async importSeatBundle(input: {
    bundle: unknown;
    ownerScope: string;
    onboarding?: unknown;
  }): Promise<{ accountId: string; seatRef: string; generation: number; idempotent: boolean }> {
    const owner = this.requireOwnerScope(input.ownerScope);
    await this.restorePersistedAccounts();
    const validated = validateSeatBundle(input.bundle, { ownerScope: owner, trustedAuthority: 'consumer' });
    if (!validated.ok) {
      throw new Error(`Seat bundle refused: ${validated.code}; ${validated.detail}`);
    }
    const bundle: SeatBundleV1 = validated.bundle;
    if (bundle.credentialClass !== 'access-only' && bundle.credentialClass !== 'static-key') {
      throw new Error('Seat bundle must be access-only; the custodian holds every refresh grant');
    }
    if (bundle.lifecycle.refreshAuthority !== 'none') {
      throw new Error('Seat bundle must not carry refresh authority into the mesh');
    }
    const meshUse = bundle.meshUse;
    if ((meshUse.kind !== 'access' && meshUse.kind !== 'static-key') || !meshUse.accessRef) {
      throw new Error('Seat bundle carries no usable access reference');
    }
    if (!bundle.lifecycle.providerExpiry) {
      throw new Error('Seat bundle requires providerExpiry; unknown expiry is not infinite validity');
    }
    // L5: an optional onboarding block is validated and bound against the
    // bundle before any registration; a refusal rejects the whole import
    // with no account persisted.
    let onboarding: SeatOnboardingV1 | null = null;
    if (input.onboarding !== undefined) {
      const blockResult = validateSeatOnboarding(input.onboarding);
      if (!blockResult.ok) {
        throw new Error(`Seat onboarding refused: ${blockResult.code}; ${blockResult.detail}`);
      }
      const bindingError = this.onboardingBindingError(blockResult.block, bundle);
      if (bindingError) {
        throw new Error(`Seat onboarding refused: onboarding-lineage-mismatch; ${bindingError}`);
      }
      onboarding = blockResult.block;
    }
    const pair: Record<SeatCli, readonly [string, string]> = {
      agy: ['gemini', 'cloud-code'],
      codex: ['openai', 'codex'],
      vibe: ['mistral', 'mistral-vibe'],
      muse: ['muse', 'muse'],
      claude: ['anthropic', 'claude-code'],
    };
    const [targetProviderId, transportProviderId] = pair[bundle.identity.cli];
    const seatRef = bundle.identity.seatRef;
    const accountId = `seat-${bundle.identity.cli}-${seatRef}`;
    const incoming = {
      epoch: bundle.lifecycle.epoch,
      generation: bundle.lifecycle.generation,
      operationId: bundle.lifecycle.operationId,
    };
    const held = this.accountsMap.get(accountId);
    const heldAuthority = held
      ? readExternalSeatAuthority(held.metadata as Record<string, unknown> | undefined)
      : null;
    if (held && heldAuthority && heldAuthority.seatRef === seatRef) {
      // The held account's owner wins: another owner scope presenting the
      // same seatRef never takes the account over, even at a higher
      // generation. Only the holding owner may advance its lineage.
      if (heldAuthority.ownerScope !== owner) {
        throw new Error('Seat bundle refused: held seat is owned by another owner scope');
      }
      const transition = classifyTransition(
        { epoch: heldAuthority.epoch, generation: heldAuthority.generation, operationId: heldAuthority.operationId },
        incoming,
      );
      if (transition === 'idempotent') {
        // L5: an idempotent reimport of the same tuple backfills a missing
        // seat record (pre-L5 imports gain export by re-presenting the bundle).
        await this.backfillSeatRecordIfMissing(accountId, bundle, onboarding);
        return { accountId, seatRef, generation: incoming.generation, idempotent: true };
      }
      // A forward transition falls through to registration below, which
      // overwrites the same stable account (no duplicate registry).
      if (transition === 'stale') {
        throw new Error(`stale-generation: incoming N-${incoming.generation} is older than current`);
      }
      if (transition === 'conflict') {
        throw new Error('conflicting reimport: same generation with a different lineage');
      }
      if (transition !== 'forward') {
        throw new Error('epoch-replacement-required: a new epoch needs the controlled replacement operation');
      }
    }
    const now = new Date().toISOString();
    const account: AccountTransportAccount = {
      accountId,
      ownerScopeRef: owner,
      accountLabel: `Seat ${bundle.identity.cli} (${seatRef})`,
      targetProviderId,
      transportProviderId,
      accessToken: meshUse.accessRef,
      expiresAt: bundle.lifecycle.providerExpiry ?? undefined,
      status: 'active',
      enrollmentCompletedAt: now,
      metadata: markExternalSeatAuthority(
        { productAccountSource: bundle.identity.packageProviderId },
        { seatRef, ownerScope: owner, ...incoming },
      ),
    };
    this.registerAccount(account, bundle.identity.credentialFormatVersion);
    await this.persistCredential(
      {
        accountId,
        accountLabel: account.accountLabel ?? accountId,
        providerId: transportProviderId,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      },
      {
        accountId,
        accessToken: meshUse.accessRef,
        // Unknown provider expiry is stored as '': Date.parse('') is NaN,
        // so every finite-date check fails closed. External seats never
        // refresh here; availability is gated by isExternalSeatUnavailable.
        expiresAt: bundle.lifecycle.providerExpiry ?? '',
        authClientConfigVersion: bundle.identity.credentialFormatVersion,
      },
      account,
    );
    // L5: persist the versioned seat record with the validated values
    // verbatim; a forward transition overwrites the N values with N+1.
    await this.writeSeatRecord(accountId, bundle, onboarding);
    return { accountId, seatRef, generation: incoming.generation, idempotent: false };
  }

  /**
   * L5 facade export beside importSeatBundle. Trusted in-process use only.
   * Refuses with a typed `seat-export-unavailable:<reason>` unless the
   * account carries the external seat marker and a seat record whose
   * lineage equals the current marker tuple. On success the stored bundle
   * and block are re-validated (consumer authority, refresh-material scan,
   * block binding) and returned verbatim from the record — no synthesized
   * field, no refresh material, no native files, ever.
   */
  async exportSeatBundle(input: {
    accountId: string;
    ownerScope: string;
  }): Promise<SeatExport> {
    const owner = this.requireOwnerScope(input.ownerScope);
    await this.restorePersistedAccounts();
    const held = this.accountsMap.get(input.accountId);
    const marker = held
      ? readExternalSeatAuthority(held.metadata as Record<string, unknown> | undefined)
      : null;
    if (!held || !marker || marker.seatRef === 'unknown') {
      throw new SeatExportUnavailableError(
        'not-a-seat',
        `account '${input.accountId}' carries no external seat marker`,
      );
    }
    if (marker.ownerScope !== owner) {
      throw new SeatExportUnavailableError(
        'owner-mismatch',
        'the held seat is owned by another owner scope',
      );
    }
    const record = await this.readSeatRecord(input.accountId);
    if (!record) {
      throw new SeatExportUnavailableError(
        'record-missing',
        'no stored seat record; re-present the same bundle to backfill',
      );
    }
    const revalidated = validateSeatBundle(record.bundle, { ownerScope: owner, trustedAuthority: 'consumer' });
    if (!revalidated.ok) {
      throw new SeatExportUnavailableError(
        'record-invalid',
        `stored bundle refused: ${revalidated.code}; ${revalidated.detail}`,
      );
    }
    const stored = revalidated.bundle;
    if (stored.credentialClass !== 'access-only' && stored.credentialClass !== 'static-key') {
      throw new SeatExportUnavailableError('record-invalid', 'stored bundle must be access-only or static-key');
    }
    if (stored.lifecycle.refreshAuthority !== 'none') {
      throw new SeatExportUnavailableError('record-invalid', 'stored bundle must not carry refresh authority');
    }
    if ((stored.meshUse.kind !== 'access' && stored.meshUse.kind !== 'static-key') || !stored.meshUse.accessRef) {
      throw new SeatExportUnavailableError('record-invalid', 'stored bundle carries no usable access reference');
    }
    if (!stored.lifecycle.providerExpiry) {
      throw new SeatExportUnavailableError('record-invalid', 'stored bundle requires providerExpiry');
    }
    const lineageMatches = stored.identity.seatRef === marker.seatRef
      && stored.lifecycle.epoch === marker.epoch
      && stored.lifecycle.generation === marker.generation
      && stored.lifecycle.operationId === marker.operationId;
    if (!lineageMatches) {
      throw new SeatExportUnavailableError(
        'lineage-mismatch',
        'stored record lineage does not equal the held marker tuple',
      );
    }
    if (record.onboarding !== null) {
      const blockResult = validateSeatOnboarding(record.onboarding);
      if (!blockResult.ok) {
        throw new SeatExportUnavailableError(
          'record-invalid',
          `stored block refused: ${blockResult.code}; ${blockResult.detail}`,
        );
      }
      const bindingError = this.onboardingBindingError(blockResult.block, stored);
      if (bindingError) {
        throw new SeatExportUnavailableError('record-invalid', `stored block misbound: ${bindingError}`);
      }
    }
    return { bundle: record.bundle, onboarding: record.onboarding };
  }

  /** §3.4 binding of an onboarding block against its bundle; null when bound. */
  private onboardingBindingError(block: SeatOnboardingV1, bundle: SeatBundleV1): string | null {
    if (block.cli !== bundle.identity.cli) return 'block cli does not match the bundle';
    if (block.seatRef !== bundle.identity.seatRef) return 'block seatRef does not match the bundle';
    if (block.accountBinding !== bundle.provenance.accountBinding) {
      return 'block accountBinding does not match the bundle';
    }
    if (block.consent.ownerScope !== bundle.identity.ownerScope) {
      return 'block consent ownerScope does not match the bundle';
    }
    const lifecycle = bundle.lifecycle;
    if (
      block.lineage.epoch !== lifecycle.epoch
      || block.lineage.generation !== lifecycle.generation
      || block.lineage.operationId !== lifecycle.operationId
    ) {
      return 'block lineage does not match the bundle lifecycle';
    }
    if (block.nativeCliVersion !== bundle.identity.nativeCliVersion) {
      return 'bundle nativeCliVersion must equal the block version';
    }
    return null;
  }

  private seatRecordKey(accountId: string): string {
    return `sentropic-llm-mesh:${accountId}:seat-record`;
  }

  private async writeSeatRecord(
    accountId: string,
    bundle: SeatBundleV1,
    onboarding: SeatOnboardingV1 | null,
  ): Promise<void> {
    const record: StoredSeatRecord = {
      version: 1,
      bundle,
      onboarding,
      storedAt: new Date().toISOString(),
    };
    await this.keyring.setSecret(this.seatRecordKey(accountId), JSON.stringify(record));
  }

  private async readSeatRecord(accountId: string): Promise<StoredSeatRecord | null> {
    const raw = await this.keyring.getSecret(this.seatRecordKey(accountId));
    if (!raw) return null;
    try {
      const record = JSON.parse(raw) as Partial<StoredSeatRecord>;
      if (record.version !== 1 || !record.bundle || typeof record.storedAt !== 'string') return null;
      if (record.onboarding !== null && record.onboarding !== undefined && typeof record.onboarding !== 'object') {
        return null;
      }
      return {
        version: 1,
        bundle: record.bundle,
        onboarding: record.onboarding ?? null,
        storedAt: record.storedAt,
      };
    } catch {
      return null;
    }
  }

  private async backfillSeatRecordIfMissing(
    accountId: string,
    bundle: SeatBundleV1,
    onboarding: SeatOnboardingV1 | null,
  ): Promise<void> {
    if (await this.readSeatRecord(accountId)) return;
    await this.writeSeatRecord(accountId, bundle, onboarding);
  }

  private async hasClaudeGrant(credential: PreparedCredential, ownerScopeRef: string): Promise<boolean> {
    const index = await this.keyring.getSecret(LocalAccountTransportService.accountIndexKey);
    for (const accountId of this.parseAccountIndex(index)) {
      const record = await this.readPublicRecord(accountId);
      if (!record || record.account.transportProviderId !== 'claude-code'
        || record.account.ownerScopeRef !== ownerScopeRef || await this.isPublicRecordRemoved(record)
        || !(await this.isPublicRecordOwnerClaimValid(record))) continue;
      const raw = await this.keyring.getSecret(`sentropic-llm-mesh:${accountId}:envelope`);
      if (!raw) continue;
      try {
        const stored = JSON.parse(raw) as CredentialEnvelope;
        // Compare only in process; never produce a token fingerprint or diagnostic.
        if (stored.accountId === accountId && stored.refreshToken === credential.refreshToken) return true;
      } catch {
        // Ignore corrupt entries, as restore does; never log stored contents.
      }
    }
    return false;
  }

  private async persistClaudeCompletion(credential: PreparedCredential, ownerScopeRef: string,
    provider: EnrollmentProvider, assertCurrent: () => void): Promise<EnrollmentCompletion> {
    // Serialize Claude enrollment index updates; no account is executable during the writes.
    const previous = this.claudePersistenceTail;
    let unlock!: () => void;
    this.claudePersistenceTail = new Promise<void>((resolve) => { unlock = resolve; });
    await previous;
    const id = credential.accountId;
    let claimed = false;
    let duplicate = false;
    try {
      assertCurrent();
      duplicate = await this.hasClaudeGrant(credential, ownerScopeRef);
      if (duplicate) throw new Error('Duplicate Claude grant');
      const metadata = await provider.resolve(credential);
      const barrier = await this.removalBarrierForEnrollment(id, ownerScopeRef);
      claimed = true;
      if (barrier) this.accountRemovalBarrierRefs.set(id, barrier);
      this.pendingClaudeAccounts.add(id);
      const now = new Date().toISOString();
      const label = `Claude (${id})`;
      const account: AccountTransportAccount = { accountId: id, ownerScopeRef, accountLabel: label,
        targetProviderId: 'anthropic', transportProviderId: 'claude-code', status: 'active',
        accessToken: credential.accessToken, refreshToken: credential.refreshToken,
        expiresAt: credential.expiresAt, enrollmentCompletedAt: now, metadata };
      assertCurrent();
      await this.persistCredential({ accountId: id, accountLabel: label, providerId: 'claude-code',
        status: 'active', createdAt: now, updatedAt: now }, credential, account);
      assertCurrent();
      await this.assertAccountOwnerClaim(id, ownerScopeRef);
      if (await this.isAccountRemoved(id)) throw new Error('Account removed');
      assertCurrent();
      this.registerAccount(account, credential.authClientConfigVersion, barrier);
      return { accountId: id, label };
    } catch {
      if (claimed) {
        // Keep the immutable owner claim and fence any partial writes on restart.
        await this.keyring.setSecret(this.removalKey(id), JSON.stringify({ v: 1,
          accountId: id, ownerScopeRef, removedAt: this.nextRemovalTimestamp() })).catch(() => {});
        await this.keyring.deleteSecret(`sentropic-llm-mesh:${id}:public`).catch(() => {});
        await this.keyring.deleteSecret(`sentropic-llm-mesh:${id}:envelope`).catch(() => {});
        await this.keyring.deleteSecret(this.seatRecordKey(id)).catch(() => {});
        this.coordinator.removeAccount(id);
        this.accountsMap.delete(id);
        this.credentialVersions.delete(id);
        this.accountRemovalBarrierRefs.delete(id);
        this.persistedPublicRaw.delete(id);
        this.persistedEnvelopeRaw.delete(id);
      }
      throw new Error(duplicate ? 'This Claude credential is already enrolled'
        : 'Claude enrollment could not be saved; reauthenticate');
    } finally {
      this.pendingClaudeAccounts.delete(id);
      unlock();
    }
  }

  async cancel(enrollmentId: string): Promise<void> {
    this.enrollmentProviders.delete(enrollmentId);
    const session = this.claudeSessions.get(enrollmentId);
    if (session) clearTimeout(session.timer);
    this.claudeSessions.delete(enrollmentId);
    for (const provider of this.providers.values()) {
      if (provider.cancel) {
        await provider.cancel(enrollmentId);
      }
    }
  }

  async listAccounts(ownerScope: string): Promise<readonly AccountPublic[]> {
    const scope = this.requireOwnerScope(ownerScope);
    await this.restorePersistedAccounts();
    const rawIndex = await this.keyring.getSecret(LocalAccountTransportService.accountIndexKey);
    const accounts: AccountPublic[] = [];
    for (const accountId of this.parseAccountIndex(rawIndex)) {
      if (this.pendingClaudeAccounts.has(accountId)) continue;
      const record = await this.readPublicRecord(accountId);
      if (
        !record
        || record.account.ownerScopeRef !== scope
        || await this.isPublicRecordRemoved(record)
        || !(await this.isPublicRecordOwnerClaimValid(record))
      ) continue;
      const expiresAt = record.providerId === 'mistral-key' ? (JSON.parse(await this.keyring.getSecret(`sentropic-llm-mesh:${accountId}:envelope`) ?? '{}') as Partial<CredentialEnvelope>).expiresAt : undefined;
      accounts.push({
        accountId: record.accountId,
        ...(record.accountLabel ? { accountLabel: record.accountLabel } : {}),
        providerId: record.providerId,
        status: this.isCredentialExpired({ expiresAt }) ? 'reauth_required' : record.status,
        ...(expiresAt ? { expiresAt } : {}),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });
    }
    return accounts;
  }

  async removeAccount(
    accountId: string,
    ownerScope: string,
  ): Promise<{ accountId: string; removed: true }> {
    const scope = this.requireOwnerScope(ownerScope);
    await this.restorePersistedAccounts();
    const record = await this.readPublicRecord(accountId);
    const existingTombstone = await this.readRemovalTombstone(accountId);
    const ownerClaim = await this.readOwnerClaim(accountId);
    if (
      (!record && !existingTombstone)
      || (record && record.account.ownerScopeRef !== scope)
      || (existingTombstone && existingTombstone.ownerScopeRef !== scope)
      || (ownerClaim && ownerClaim.ownerScopeRef !== scope)
    ) {
      throw new Error(`Account '${accountId}' not found`);
    }

    const existingBarrierStillApplies = existingTombstone
      && (!record || record.removalBarrierRef !== existingTombstone.removedAt);
    if (!existingBarrierStillApplies) {
      const tombstone: AccountRemovalTombstone = {
        v: 1,
        accountId,
        ownerScopeRef: scope,
        removedAt: this.nextRemovalTimestamp(existingTombstone?.removedAt),
      };
      await this.keyring.setSecret(this.removalKey(accountId), JSON.stringify(tombstone));
    }

    this.evictCachedAccount(accountId);
    await this.keyring.deleteSecret(`sentropic-llm-mesh:${accountId}:envelope`);
    await this.keyring.deleteSecret(`sentropic-llm-mesh:${accountId}:public`);
    await this.keyring.deleteSecret(this.seatRecordKey(accountId));
    return { accountId, removed: true };
  }

  private evictCachedAccount(accountId: string): void {
    this.coordinator.removeAccount(accountId);
    this.accountsMap.delete(accountId);
    this.credentialVersions.delete(accountId);
    this.credentialIssuedAtMs.delete(accountId);
    this.accountRemovalBarrierRefs.delete(accountId);
    this.museDeviceGrants.delete(accountId);
    this.persistedPublicRaw.delete(accountId);
    this.persistedEnvelopeRaw.delete(accountId);
  }

  // ── Account Registration for Coordinator ──────────────────────────────
  registerAccount(
    account: AccountTransportAccount,
    configVersion = 'v1.0.0',
    removalBarrierRef?: string,
  ): void {
    const executableAccount = this.coordinator.addAccount(account);
    this.accountsMap.set(account.accountId, executableAccount);
    this.credentialVersions.set(account.accountId, configVersion);
    // A (re-)enrollment opens a fresh alert epoch: the owner has just
    // re-authenticated, so the next outage must alert again. The
    // pre-expiry warning window reopens as well.
    this.alertedReauth.delete(account.accountId);
    this.warnedExpiringNoGrant.delete(account.accountId);
    const enrolledAtMs = account.enrollmentCompletedAt
      ? Date.parse(account.enrollmentCompletedAt)
      : Number.NaN;
    this.credentialIssuedAtMs.set(account.accountId,
      Number.isFinite(enrolledAtMs) ? enrolledAtMs : this.nowMs());
    if (removalBarrierRef) {
      this.accountRemovalBarrierRefs.set(account.accountId, removalBarrierRef);
    } else {
      this.accountRemovalBarrierRefs.delete(account.accountId);
    }
  }

  // ── Runtime (called via facade by h2a gateway) ─────────────────────────
  // Serialize credential changes, never the inference using the returned lease.
  private async withDirectAccount<T>(accountId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.directOperations.get(accountId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    this.directOperations.set(accountId, current);
    try {
      return await current;
    } finally {
      if (this.directOperations.get(accountId) === current) this.directOperations.delete(accountId);
    }
  }

  /** Verify the persisted application and owner before acquire can rotate a credential. */
  async acquireDirect(input: AccountTransportAcquireInput & { accountId: string; ownerScopeRef: string },
    profileId?: string): Promise<AccountTransportAcquisition> {
    const { accountId, ownerScopeRef, transportProviderId, targetProviderId } = input;
    const unavailable = () => new AccountTransportAcquireError('Selected account unavailable', 'no_active_account');
    if (!accountId?.trim() || !ownerScopeRef?.trim()) throw unavailable();
    return this.withDirectAccount(accountId, async () => {
      // A local renewal finishes before the next read. No persisted refusal is bypassed.
      const key = `sentropic-llm-mesh:${accountId}:public`;
      const publicRaw = await this.keyring.getSecret(key);
      const record = publicRaw && this.parsePublicRecord(accountId, publicRaw);
      if (!record || record.status !== 'active' || record.account.status !== 'active'
        || record.account.accountId !== accountId || record.account.ownerScopeRef !== ownerScopeRef
        || record.providerId !== transportProviderId || record.account.transportProviderId !== transportProviderId
        || record.account.targetProviderId !== targetProviderId || isExternalSeatAccount(record.account)
        || (transportProviderId === 'claude-code' && (!profileId || record.account.metadata?.enrollmentMethod !== 'browser'
          || record.account.metadata.authClientConfigVersion !== profileId))
        || (await this.readOwnerClaim(accountId))?.ownerScopeRef !== ownerScopeRef
        || await this.isPublicRecordRemoved(record)) throw unavailable();

      if (!this.accountsMap.has(accountId)) {
        const index = await this.keyring.getSecret(LocalAccountTransportService.accountIndexKey);
        if (!this.parseAccountIndex(index).includes(accountId)) throw unavailable();
      }
      const envelopeRaw = await this.keyring.getSecret(`sentropic-llm-mesh:${accountId}:envelope`);
      if (!envelopeRaw || this.pendingClaudeAccounts.has(accountId) || this.refreshInFlight.has(accountId)) {
        throw unavailable();
      }
      if (!this.accountsMap.has(accountId) || publicRaw !== this.persistedPublicRaw.get(accountId)
        || envelopeRaw !== this.persistedEnvelopeRaw.get(accountId)) {
        let envelope: CredentialEnvelope;
        try { envelope = JSON.parse(envelopeRaw) as CredentialEnvelope; }
        catch { throw unavailable(); }
        if (envelope?.accountId !== accountId || (profileId && envelope.authClientConfigVersion !== profileId)) {
          throw unavailable();
        }
        this.restoreCredential(record, envelope, publicRaw, envelopeRaw);
        this.claimedOwnerScopes.set(accountId, ownerScopeRef);
      }
      if (profileId && this.credentialVersions.get(accountId) !== profileId) throw unavailable();
      const lease = await this.acquireLoaded(input, { publicRaw, envelopeRaw });
      try {
        // A different writer can revoke the grant even after the refresh commit.
        if (await this.keyring.getSecret(key) !== this.persistedPublicRaw.get(accountId)) throw unavailable();
        return lease;
      } catch (error) {
        await this.release(lease);
        throw error;
      }
    });
  }

  async acquire(input: AccountTransportAcquireInput): Promise<AccountTransportAcquisition> {
    await this.restorePersistedAccounts();
    return this.acquireLoaded(input);
  }

  private async acquireLoaded(input: AccountTransportAcquireInput,
    direct?: DirectGrantSnapshot): Promise<AccountTransportAcquisition> {
    // A pinned account held under another owner scope is a hard safety
    // refusal with its own typed code, never a generic absence that a
    // caller could mistake for a stale candidate (design §4.2).
    if (input.accountId) {
      const pinned = this.accountsMap.get(input.accountId);
      // Fail closed: a pinned acquire must present an owner scope, the
      // pinned account must carry one, and they must be equal. Two
      // absent scopes (omitted caller scope, legacy account) never
      // count as a match.
      if (pinned && (!input.ownerScopeRef || !pinned.ownerScopeRef
        || pinned.ownerScopeRef !== input.ownerScopeRef)) {
        throw new AccountTransportAcquireError(
          `Account ${input.accountId} belongs to another owner scope`,
          'scope-mismatch',
        );
      }
    }
    // Attempt coordinator acquisition
    let acquisition: AccountTransportAcquisition;
    try {
      acquisition = await this.coordinator.acquire(input);
    } catch (err) {
      if (err instanceof AccountTransportAcquireError) {
        throw err;
      }
      throw new AccountTransportAcquireError(
        `Acquire failed for ${input.transportProviderId}`,
        'no_active_account',
      );
    }

    const acquiredAccountId = acquisition.material.accountId ?? acquisition.lease.accountId;
    if (await this.isAccountRemoved(acquiredAccountId)) {
      await acquisition.release?.();
      throw new AccountTransportAcquireError(
        `Account ${acquiredAccountId} has been removed`,
        'account-removed',
      );
    }

    const account = this.accountsMap.get(acquisition.material.accountId ?? '');
    const nowMs = typeof input.now === 'number' ? input.now : this.nowMs();

    // Check if access token is expired
    // L1 external policy: custodied seats never refresh here and never
    // serve on unknown expiry. Expired or dateless access becomes
    // access-unavailable; valid access is returned directly with the owner
    // claim and policy retained. Mesh-managed device-flow seats fall
    // through to refreshToken(), which dispatches them to the muse-code
    // device provider.
    const externallyManaged = !!account && isExternalSeatAccount(account);
    if (account && externallyManaged && isExternalSeatUnavailable(account, nowMs)) {
      await acquisition.release?.();
      throwExternalSeatUnavailable(account);
    }
    if (account && account.expiresAt) {
      const expiresAtMs = new Date(account.expiresAt).getTime();
      if (!externallyManaged && (expiresAtMs <= nowMs || this.refreshInFlight.has(account.accountId))) {
        try {
          const version = this.credentialVersions.get(account.accountId) ?? 'v1.0.0';
          const deviceGrant = this.museDeviceGrants.get(account.accountId);
          const refreshed = await this.refreshToken({
            accountId: account.accountId,
            refreshToken: account.refreshToken ?? undefined,
            credentialVersion: version,
            ...(deviceGrant ? { museDeviceAccessToken: deviceGrant } : {}),
          }, direct);

          acquisition.authRefreshedDuringAcquire = true;
          // Update material with refreshed token
          acquisition.material.accessToken = refreshed.accessToken;
          if (refreshed.refreshToken) {
            acquisition.material.refreshToken = refreshed.refreshToken;
          }
          acquisition.material.expiresAt = refreshed.expiresAt;
        } catch (error) {
          await acquisition.release?.();
          if (error instanceof AccountTransportAcquireError) throw error;
          throw new AccountTransportAcquireError(
            `Account ${account.accountId} token refresh failed; reauthentication required`,
            'no_active_account',
          );
        }
      }
      // Acquisition may have snapshotted the old token before another caller published.
      acquisition.material.accessToken = account.accessToken ?? undefined;
      acquisition.material.refreshToken = account.refreshToken ?? undefined;
      acquisition.material.expiresAt = account.expiresAt ?? undefined;
    }

    return acquisition;
  }

  async release(acquisition: AccountTransportAcquisition): Promise<void> {
    // Q2B abort -> release reservation without recording an outcome / zero account impact
    await acquisition.release?.();
  }

  async recordDirectAuthFailure(acquisition: AccountTransportAcquisition): Promise<void> {
    const { accountId } = acquisition.lease;
    return this.withDirectAccount(accountId, async () => {
      const account = this.accountsMap.get(accountId);
      // A late 401 for an older credential must not invalidate its replacement.
      if (account?.status !== 'active' || account.accessToken !== acquisition.material.accessToken
        || this.refreshInFlight.has(accountId)) return;
      if (account.refreshToken) {
        // Only the token endpoint can distinguish expiry or clock skew from revocation.
        account.expiresAt = new Date(0).toISOString();
        return;
      }
      await acquisition.recordOutcome({ status: 'auth_failed' });
      await this.persistAccountState(account);
    });
  }

  createRouteDirectory(runtime: Pick<LlmMesh, 'generate' | 'stream'>): AccountDirectoryPort {
    return {
      listEligible: async (subject) => this.listRouteAccounts(subject),
      listDiagnostics: async (subject) => this.listRouteDiagnostics(subject),
      prepareAttempt: async (input) => {
        const acquisition = await this.acquire({
          accountId: input.accountRef,
          ownerScopeRef: input.subject.ownerScopeRef,
          ...(input.affinityRef ? { affinityKey: input.affinityRef } : {}),
          targetProviderId: input.target.providerId,
          transportProviderId: input.target.transportProviderId,
          modelId: input.target.modelId,
          userId: input.subject.principalRef,
          requestId: `${input.requestId}:${input.attemptIndex}`,
        });
        this.routeAttemptSequence += 1;
        return this.routeAttempt(runtime, acquisition, input.target,
          `attempt_${this.routeAttemptSequence.toString(36)}`);
      },
      recoverSameAccountAttempt: async (input) => this.recoverRouteAttempt(runtime, input),
    };
  }

  /**
   * Same-account recovery for the priority executor (design §5): refresh
   * the account's own grant through the existing single-flight/CAS refresh
   * machinery, then reacquire a fresh attempt pinned to the same account.
   * Never bypasses removal barriers, owner scope or status checks; Muse
   * CLI-imported and externally custodied seats are unsupported because
   * their refresh does not come from an independent per-account grant.
   */
  private async recoverRouteAttempt(
    runtime: Pick<LlmMesh, 'generate' | 'stream'>,
    input: {
      readonly subject: import('../routing-contracts.js').VerifiedRoutingSubject;
      readonly accountRef: string;
      readonly target: PlannedRouteTarget;
      readonly requestId: string;
      readonly attemptIndex: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<PreparedRouteAttempt> {
    const { subject, accountRef, target } = input;
    function fail(kind: AccountRecoveryFailureKind, message: string): never {
      throw new AccountRecoveryError(kind, message);
    }
    if (input.signal?.aborted) fail('transient', 'Account recovery cancelled');
    await this.restorePersistedAccounts();
    if (await this.isAccountRemoved(accountRef).catch(() => false)) {
      fail('removed', `Account ${accountRef} has been removed`);
    }
    const account = this.accountsMap.get(accountRef);
    if (!account) fail('removed', `Account ${accountRef} has been removed`);
    if (account.ownerScopeRef !== subject.ownerScopeRef) {
      fail('terminal', 'Account belongs to another owner scope');
    }
    if (account.status === 'reauth_required' || account.status === 'disabled') {
      fail('definitive', 'Account requires reauthentication');
    }
    if (isExternalSeatAccount(account)) {
      fail('unsupported', 'Externally custodied seats cannot refresh here');
    }
    const isMuseSeat = account.transportProviderId === 'muse'
      || account.transportProviderId === 'muse-code'
      || target.transportProviderId === 'muse-code';
    if (isMuseSeat && !isDeviceFlowSeatAccount(account)) {
      fail('unsupported', 'CLI-imported Muse seats cannot refresh from a shared CLI store');
    }
    try {
      const version = this.credentialVersions.get(accountRef) ?? 'v1.0.0';
      const deviceGrant = this.museDeviceGrants.get(accountRef);
      await this.refreshToken({
        accountId: accountRef,
        refreshToken: account.refreshToken ?? undefined,
        credentialVersion: version,
        ...(deviceGrant ? { museDeviceAccessToken: deviceGrant } : {}),
      });
    } catch (error) {
      if (error instanceof RefreshDeferredError) {
        fail('transient', 'Token refresh deferred; retry later');
      }
      if (error instanceof AccountTransportAcquireError && error.code === 'account-removed') {
        fail('removed', error.message);
      }
      fail('definitive', error instanceof Error ? error.message : 'Token refresh failed');
    }
    if (input.signal?.aborted) fail('transient', 'Account recovery cancelled');
    const current = this.accountsMap.get(accountRef);
    if (!current || current.ownerScopeRef !== subject.ownerScopeRef) {
      fail('terminal', 'Recovered account identity or owner scope mismatch');
    }
    if (await this.isAccountRemoved(accountRef).catch(() => false)) {
      fail('removed', `Account ${accountRef} has been removed`);
    }
    if (current.status === 'reauth_required' || current.status === 'disabled') {
      fail('definitive', 'Account requires reauthentication after refresh');
    }
    let acquisition: AccountTransportAcquisition;
    try {
      acquisition = await this.acquire({
        accountId: accountRef,
        ownerScopeRef: subject.ownerScopeRef,
        targetProviderId: target.providerId,
        transportProviderId: target.transportProviderId,
        modelId: target.modelId,
        userId: subject.principalRef,
        requestId: `${input.requestId}:${input.attemptIndex}:recovery`,
      });
    } catch (error) {
      if (error instanceof RefreshDeferredError) {
        fail('transient', 'Token refresh deferred; retry later');
      }
      if (error instanceof AccountTransportAcquireError && error.code === 'account-removed') {
        fail('removed', error.message);
      }
      fail('definitive', error instanceof Error ? error.message : 'Account reacquisition failed');
    }
    if (acquisition.lease.accountId !== accountRef) {
      await acquisition.release?.().catch(() => {});
      fail('terminal', 'Recovered acquisition identity differs from the plan pin');
    }
    // Snapshot the revision only now, after reacquisition: acquire may
    // itself legitimately apply a shared in-flight refresh (or refresh
    // a short-lived recovery token again), and the replay attestation
    // must bind to the credential actually acquired, not to a
    // pre-acquire snapshot that would misclassify that legitimate
    // refresh as a supersession (design §5). Supersession after this
    // point still fails closed at the planner's fresh-listing compare.
    const afterAcquire = this.accountsMap.get(accountRef);
    if (!afterAcquire || afterAcquire.ownerScopeRef !== subject.ownerScopeRef) {
      await acquisition.release?.().catch(() => {});
      fail('terminal', 'Recovered account identity or owner scope mismatch');
    }
    const refreshedRevision = this.accountRevision(afterAcquire);
    this.routeAttemptSequence += 1;
    return this.routeAttempt(
      runtime, acquisition, target,
      `attempt_${this.routeAttemptSequence.toString(36)}`,
      { authRefreshConsumed: true, attestedRevision: refreshedRevision },
    );
  }

  private async listRouteDiagnostics(
    subject: import('../routing-contracts.js').VerifiedRoutingSubject,
  ): Promise<readonly import('../routing-contracts.js').RouteAvailabilityDiagnostic[]> {
    await this.restorePersistedAccounts();
    const diagnostics: import('../routing-contracts.js').RouteAvailabilityDiagnostic[] = [];
    if ([...this.accountsMap.values()].some((account) =>
      account.transportProviderId === 'codex' && !account.ownerScopeRef)) {
      diagnostics.push({
        code: 'reenrollment-required',
        transportProviderId: 'codex',
        // Lot 7: the repair action rides in the message so a 503 body can
        // tell the operator exactly what to do.
        message: 'Codex enrollment must be renewed for owner-scoped routing;'
          + ' re-enroll the codex account to restore routing',
      });
    }
    // Per-account diagnostics carry a deterministic sort key: never
    // accountsMap insertion order. A rate-limited seat (rank 0, shortest
    // remaining cooldown first) outranks a reauth-required seat (rank 1),
    // so a transient quota refusal on a healthy account never pages the
    // operator to reauthenticate while the credential is still valid.
    const accountDiagnostics: Array<{
      diagnostic: import('../routing-contracts.js').RouteAvailabilityDiagnostic;
      rank: number;
      remainingMs: number;
      transport: string;
      accountId: string;
    }> = [];
    // One clock read for the whole scan: a per-account sampling would let a
    // mid-loop clock tick bias tied cooldowns toward accountsMap insertion
    // order.
    const nowMs = this.nowMs();
    for (const account of this.accountsMap.values()) {
      if (account.ownerScopeRef !== subject.ownerScopeRef) {
        continue;
      }
      // A credential is reauth-required when its status has already flipped
      // (a refresh failed) or when it is expired with no refresh token to
      // mint a fresh access token silently — otherwise expiry dies silently
      // as no-eligible-account.
      if (!this.requiresReauth(account)) {
        // A cooldown only claims the rate-limit code when it came from a
        // rate_limited outcome, i.e. a classified retry-delay note exists
        // (a number when the provider asked for a delay, null when it did
        // not). A non-quota cooldown (5xx backoff, transient refresh
        // cooldown, restored legacy record) is never reported as
        // `rate-limited`; it stays a plain cooldown readiness state.
        if (account.status !== 'cooldown') {
          continue;
        }
        const parseInstant = (value: Date | string | null | undefined): number =>
          value instanceof Date
            ? value.getTime()
            : typeof value === 'string' && value
              ? Date.parse(value)
              : Number.NaN;
        const cooldownUntilMs = parseInstant(account.cooldownUntil);
        // The quota window ends at rateLimitUntil when the coordinator
        // tracked one; legacy records (note + cooldown only) fall back to
        // the overall cooldown horizon. A short sibling rate limit inside
        // a longer non-quota cooldown therefore stops reporting here
        // while the seat remains in cooldown.
        const rateLimitUntilMs = parseInstant(account.rateLimitUntil);
        const windowUntilMs = Number.isFinite(rateLimitUntilMs)
          ? rateLimitUntilMs
          : (account.lastRateLimitRetryAfterMs === undefined ? Number.NaN : cooldownUntilMs);
        if (!Number.isFinite(windowUntilMs) || windowUntilMs <= nowMs) {
          continue;
        }
        const transport = account.transportProviderId;
        // Decay the reported delay against the explicit provider ask when
        // one is tracked (a headerless extension must not erase it);
        // otherwise fall back to the legacy note decayed against the
        // window. Never floored below a retryable 1 second while active.
        const explicitRetryUntilMs = parseInstant(account.explicitRetryUntil);
        const storedRetryMs = account.lastRateLimitRetryAfterMs;
        const legacyRetryMs = typeof storedRetryMs === 'number' && storedRetryMs > 0
          ? Math.min(storedRetryMs, windowUntilMs - nowMs)
          : undefined;
        const retryAfterMs = Number.isFinite(explicitRetryUntilMs) && explicitRetryUntilMs > nowMs
          ? Math.min(explicitRetryUntilMs - nowMs, windowUntilMs - nowMs)
          : legacyRetryMs;
        const effectiveRetryAfterMs = retryAfterMs !== undefined
          ? Math.max(1, Math.ceil(retryAfterMs))
          : undefined;
        const retryAfter = effectiveRetryAfterMs !== undefined
          ? Math.ceil(effectiveRetryAfterMs / 1_000)
          : undefined;
        accountDiagnostics.push({
          diagnostic: {
            code: 'rate-limited',
            transportProviderId: transport,
            message: retryAfter !== undefined
              ? `${transport} provider quota or rate limit exceeded; retry after ${retryAfter}s`
              : `${transport} provider quota or rate limit exceeded; retry later`,
            ...(effectiveRetryAfterMs !== undefined
              ? { retryAfterMs: effectiveRetryAfterMs, retryAfter }
              : {}),
          },
          rank: 0,
          remainingMs: windowUntilMs - nowMs,
          transport,
          accountId: account.accountId,
        });
        continue;
      }
      const transport = account.transportProviderId;
      // The stored expiry is owner data, never a validated date, and this
      // message is client-facing. The expired-at wording applies only when
      // the expiry predicate holds (a past instant) — a revoked-but-
      // unexpired credential keeps the generic renewal wording. The emitted
      // timestamp is the canonical ISO instant, never the raw stored string
      // (which may carry non-canonical annotations).
      const rawExpiry = account.expiresAt;
      const parsedExpiry = typeof rawExpiry === 'string' && rawExpiry
        ? Date.parse(rawExpiry)
        : Number.NaN;
      const expiredAt = Number.isFinite(parsedExpiry) && parsedExpiry <= nowMs
        ? new Date(parsedExpiry).toISOString()
        : undefined;
      accountDiagnostics.push({
        diagnostic: {
          code: 'reauth-required',
          transportProviderId: transport,
          message: expiredAt
            ? `${transport} credential expired at ${expiredAt};`
              + ` reauthenticate the ${transport} account to restore routing`
            : `${transport} authentication must be renewed;`
              + ` reauthenticate the ${transport} account to restore routing`,
        },
        rank: 1,
        remainingMs: Number.MAX_SAFE_INTEGER,
        transport,
        accountId: account.accountId,
      });
    }
    // Deterministic tie-breaks: code-unit comparison, never the host
    // locale's collation (ICU orders "a" before "A").
    const compareCodeUnit = (left: string, right: string): number =>
      (left < right ? -1 : left > right ? 1 : 0);
    accountDiagnostics.sort((left, right) => left.rank - right.rank
      || left.remainingMs - right.remainingMs
      || compareCodeUnit(left.transport, right.transport)
      || compareCodeUnit(left.accountId, right.accountId));
    // Ranked per-account entries lead the list: the pre-loop
    // reenrollment-required diagnostic collected above must never sit at
    // diagnostics[0] ahead of a rank-0 rate-limited entry, or consumers
    // reading the array head would miss the 429 entirely.
    return [...accountDiagnostics.map((entry) => entry.diagnostic), ...diagnostics];
  }

  private isCredentialExpired(account: { expiresAt?: string | null }): boolean {
    if (!account.expiresAt) return false;
    const expiresAtMs = Date.parse(account.expiresAt);
    return Number.isFinite(expiresAtMs) && expiresAtMs <= this.nowMs();
  }

  /**
   * True when the account cannot recover on its own: its status already
   * flipped to reauth_required (a refresh failed), or its ACCESS token is
   * expired with no renewable grant. A merely expired access token with a
   * live refresh token — or a device-flow Muse seat with a stored dca
   * token for re-mint — stays ready: acquire() renews it before dispatch.
   * Unknown expiry ('') is valid until the provider rejects it.
   */
  private requiresReauth(account: {
    accountId?: string | null; status?: string | null; refreshToken?: string | null; expiresAt?: string | null;
  }): boolean {
    if (account.status === 'reauth_required') return true;
    if (!this.isCredentialExpired(account)) return false;
    if (account.refreshToken) return false;
    if (typeof account.accountId === 'string' && this.museDeviceGrants.has(account.accountId)) return false;
    return true;
  }

  private async listRouteAccounts(
    subject: import('../routing-contracts.js').VerifiedRoutingSubject,
  ): Promise<readonly EligibleAccountDescriptor[]> {
    await this.restorePersistedAccounts();
    const recovered = this.coordinator.refreshLifecycle();
    await Promise.all(recovered.flatMap((accountId) => {
      const account = this.accountsMap.get(accountId);
      return account ? [this.persistAccountState(account)] : [];
    }));
    return [...this.accountsMap.values()]
      .filter((account) => account.ownerScopeRef === subject.ownerScopeRef)
      .map((account) => ({
      accountRef: account.accountId,
      diagnosticAccountRef: this.diagnosticAccountRef(account.accountId),
      targetProviderId: account.targetProviderId,
      transportProviderId: account.transportProviderId,
      supportedModelIds: supportedModelIdsForAccount(account),
      enrollmentCompletedAt: account.enrollmentCompletedAt ?? '1970-01-01T00:00:00.000Z',
      ...(account.priority !== undefined ? { priority: account.priority } : {}),
      readiness: this.requiresReauth(account)
        ? 'reauth-required'
        : account.status === 'active' || account.status === undefined
          ? 'ready'
          : account.status === 'reauth_required'
            ? 'reauth-required'
            : account.status,
      revision: this.accountRevision(account),
      }));
  }

  /** Single source for the eligibility revision string (design §5). */
  private accountRevision(account: AccountTransportAccount): string {
    return [
      this.credentialVersions.get(account.accountId) ?? 'v1.0.0',
      account.expiresAt ?? '', account.status ?? 'active', account.enrollmentCompletedAt ?? '',
    ].join(':');
  }

  private routeAttempt(
    runtime: Pick<LlmMesh, 'generate' | 'stream'>,
    acquisition: AccountTransportAcquisition,
    target: PlannedRouteTarget,
    attemptRef: string,
    options?: {
      readonly authRefreshConsumed?: boolean;
      readonly attestedRevision?: string;
    },
  ): PreparedRouteAttempt {
    const routeRequest = <T extends Parameters<LlmMesh['generate']>[0]>(request: T): T => ({
      ...request,
      providerId: target.providerId as ProviderId,
      modelId: target.modelId,
      auth: { material: acquisition.material, descriptor: acquisition.descriptor },
      ...(target.effort
        ? { reasoning: { ...request.reasoning, effort: target.effort as never } }
        : {}),
    });
    let terminal = false;
    const record = async (classification: RouteFailureClassification) => {
      if (terminal) return;
      terminal = true;
      await acquisition.recordOutcome({
        status: classification.reason === 'auth-failed' ? 'auth_failed'
          : classification.reason === 'rate-limited' ? 'rate_limited' : 'failed',
        ...(classification.retryAfterMs !== undefined
          ? { retryAfterMs: classification.retryAfterMs }
          : {}),
      });
      const account = this.accountsMap.get(acquisition.lease.accountId);
      if (account) await this.persistAccountState(account);
    };
    const attested = this.accountsMap.get(acquisition.lease.accountId);
    const attestedRevision = options?.attestedRevision
      ?? (attested ? this.accountRevision(attested) : undefined);
    return {
      attemptRef,
      accountRef: acquisition.lease.accountId,
      ...(attestedRevision !== undefined ? { revision: attestedRevision } : {}),
      ...(options?.authRefreshConsumed || acquisition.authRefreshedDuringAcquire
        ? { authRefreshConsumed: true as const } : {}),
      generate: (request) => runtime.generate(routeRequest(request)),
      stream: (request) => runtime.stream(routeRequest(request)),
      recordOutcome: record,
      async markCommitted() {},
      complete: async () => {
        if (terminal) return;
        terminal = true;
        await acquisition.recordOutcome({ status: 'success' });
        // A success clears the rate-limit retry-delay note in the
        // coordinator; persist it so a restored record cannot resurface a
        // stale provider delay from an earlier refusal.
        const account = this.accountsMap.get(acquisition.lease.accountId);
        if (account) await this.persistAccountState(account);
      },
      releaseCancelled: async () => {
        if (terminal) return;
        terminal = true;
        await this.release(acquisition);
      },
      releaseForRecovery: async () => {
        if (terminal) return { recordOutcome: async () => {}, discard: async () => {} };
        terminal = true;
        const deferred = await acquisition.releaseWithDeferredOutcome?.();
        if (!deferred) await this.release(acquisition);
        let settled = false;
        return {
          recordOutcome: async (classification) => {
            if (settled) return;
            settled = true;
            if (deferred) {
              await deferred.recordOutcome({
                status: classification.reason === 'auth-failed' ? 'auth_failed'
                  : classification.reason === 'rate-limited' ? 'rate_limited' : 'failed',
                ...(classification.retryAfterMs !== undefined
                  ? { retryAfterMs: classification.retryAfterMs }
                  : {}),
              });
              const account = this.accountsMap.get(acquisition.lease.accountId);
              if (account) await this.persistAccountState(account);
            } else if (classification.reason === 'auth-failed') {
              await this.markReauthRequired(acquisition.lease.accountId).catch(() => {});
            }
          },
          discard: async () => {
            if (settled) return;
            settled = true;
            await deferred?.discard();
          },
        };
      },
    };
  }

  private diagnosticAccountRef(accountId: string): string {
    let hash = 2_166_136_261;
    for (const char of accountId) hash = Math.imul(hash ^ char.charCodeAt(0), 16_777_619);
    return `acct_${(hash >>> 0).toString(36)}`;
  }

  // ── Internal — never exposed to h2a ───────────────────────────────────────
  private async completeEnrollment(_input: CompleteEnrollmentInput): Promise<void> {
    // Handled internally by EnrollmentProvider.complete()
  }

  private async refreshToken(input: RefreshInput, direct?: DirectGrantSnapshot): Promise<PreparedCredential> {
    // L1 external policy: custodied seats never renew here; refuse before the
    // single-flight map so no state mutates and no provider is called.
    const held = this.accountsMap.get(input.accountId);
    if (held && isExternalSeatAccount(held)) throwExternalSeatUnavailable(held);
    // P0-5: Single-flight refresh map to prevent parallel refresh races
    if (this.refreshInFlight.has(input.accountId)) {
      return this.refreshInFlight.get(input.accountId)!;
    }

    const refreshPromise = (async () => {
      const account = this.accountsMap.get(input.accountId);
      let requestMayHaveBeenSent = false;
      let externalConflict = false;
      let refreshCas: { expectedPublicRaw: string; expectedEnvelopeRaw: string | null } | undefined;
      try {
        // L1 (a): a mesh-managed device-flow Muse grant refreshes through
        // the muse-code device provider with its stored refresh token,
        // never by re-reading the CLI store (which may hold another login).
        // Externally custodied seats were refused above.
        const providerId = account && isDeviceFlowSeatAccount(account)
          ? 'muse-code'
          : (account?.transportProviderId ?? 'cloud-code');
        const provider = this.providers.get(providerId);

        if (!provider) {
          throw new Error(`No provider registered for refresh: ${providerId}`);
        }

        if (account?.status === 'reauth_required') throw new Error('Reauthentication required');
        // Fence persisted grants before a potentially rotating request. A crash or
        // storage outage afterwards must not make a restart replay the old token.
        const rawPublic = direct?.publicRaw ?? await this.keyring.getSecret(`sentropic-llm-mesh:${input.accountId}:public`);
        const rawEnvelope = direct?.envelopeRaw ?? await this.keyring.getSecret(`sentropic-llm-mesh:${input.accountId}:envelope`);
        const record = rawPublic ? this.parsePublicRecord(input.accountId, rawPublic) : null;
        if (rawPublic && record) {
          await this.assertAccountOwnerClaim(input.accountId, account?.ownerScopeRef);
          if (await this.isAccountRemoved(input.accountId)) throw new Error('Account removed');
          const fenceJson = JSON.stringify({
            ...record, status: 'reauth_required', account: { ...record.account, status: 'reauth_required' },
          });
          this.attemptedFenceRaw.set(input.accountId, fenceJson);
          try {
            await this.writePublicRecord(input.accountId, fenceJson, true, direct);
          } catch (fenceErr) {
            if (fenceErr instanceof ExternalCredentialConflictError) {
              this.attemptedFenceRaw.delete(input.accountId);
              externalConflict = true;
            }
            throw fenceErr;
          }
          this.attemptedFenceRaw.delete(input.accountId);
          refreshCas = { expectedPublicRaw: fenceJson, expectedEnvelopeRaw: rawEnvelope };
        }
        requestMayHaveBeenSent = true;
        const withDeviceGrant = providerId === 'muse-code' && !input.museDeviceAccessToken
          ? { museDeviceAccessToken: this.museDeviceGrants.get(input.accountId) }
          : {};
        const refreshInput = providerId === 'claude-code'
          ? { ...input, grantedScopes: account?.metadata?.scopes }
          : providerId === 'muse-code'
            ? { ...input, ...withDeviceGrant }
            : input;
        const refreshed = await provider.refresh(refreshInput);
        const refreshedExpiryMs = refreshed.expiresAt ? Date.parse(refreshed.expiresAt) : Number.NaN;
        const refreshedExpiryUnknown = !refreshed.expiresAt;
        const refreshedExpiryValid = refreshedExpiryUnknown
          || (Number.isFinite(refreshedExpiryMs) && refreshedExpiryMs > this.nowMs());
        if (!account || refreshed.accountId !== input.accountId
          || !refreshed.accessToken?.trim() || /[\r\n]/.test(refreshed.accessToken)
          || !refreshedExpiryValid
          || (providerId === 'claude-code' && refreshed.authClientConfigVersion !== input.credentialVersion)
          || (refreshed.refreshToken !== undefined && (!refreshed.refreshToken.trim()
            || /[\r\n]/.test(refreshed.refreshToken)))) throw new Error('Invalid refresh grant');
        const nextDeviceGrant = refreshed.museDeviceAccessToken
          ?? (providerId === 'muse-code' ? this.museDeviceGrants.get(input.accountId) : undefined)
          ?? input.museDeviceAccessToken;
        if (nextDeviceGrant) {
          this.museDeviceGrants.set(input.accountId, nextDeviceGrant);
        }
        const updated = { ...account, accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? account.refreshToken, expiresAt: refreshed.expiresAt };
        if (providerId === 'claude-code') {
          const metadata = await provider.resolve(refreshed);
          updated.metadata = { ...account.metadata, ...metadata,
            enrollmentMethod: account.metadata?.enrollmentMethod };
        }
        const now = new Date().toISOString();
        const persistedDeviceGrant = this.museDeviceGrants.get(input.accountId);
        await this.persistCredential({ accountId: account.accountId,
          accountLabel: account.accountLabel ?? undefined, providerId, status: 'active',
          createdAt: account.enrollmentCompletedAt ?? now, updatedAt: now },
        { ...refreshed, refreshToken: updated.refreshToken ?? undefined,
          ...(persistedDeviceGrant ? { museDeviceAccessToken: persistedDeviceGrant } : {}) }, updated, refreshCas);
        if (await this.isAccountRemoved(input.accountId)) throw new Error('Account removed');
        Object.assign(account, updated);
        this.credentialVersions.set(input.accountId, refreshed.authClientConfigVersion);
        // The refreshed credential restarts its own TTL from this issuance.
        this.credentialIssuedAtMs.set(input.accountId, this.nowMs());
        return { ...refreshed, refreshToken: updated.refreshToken ?? undefined,
          ...(persistedDeviceGrant ? { museDeviceAccessToken: persistedDeviceGrant } : {}) };
      } catch (error) {
        if (externalConflict || error instanceof ExternalCredentialConflictError) {
          throw new RefreshDeferredError();
        }
        if ((account && !this.accountsMap.has(input.accountId))
          || await this.isAccountRemoved(input.accountId).catch(() => false)) {
          throw new AccountTransportAcquireError(`Account ${input.accountId} has been removed`, 'account-removed');
        }
        const failure: RefreshFailureKind = error instanceof ClaudeRefreshPreparationError
          ? 'retry'
          : classifyRefreshFailure(error);
        if ((!requestMayHaveBeenSent || failure === 'retry')
          && account?.status !== 'reauth_required') {
          // The grant was provably not consumed: either no provider request
          // went out yet (a fence write can commit and then throw), or the
          // token endpoint answered with an explicit 429/5xx. Restore the
          // pre-request fence and defer without flipping. Every other
          // failure (timeout, reset, mint/persistence after a possible
          // rotation) falls through to the fail-closed flip below.
          if (account) await this.persistAccountState(account, true).catch(() => {});
          throw new RefreshDeferredError();
        }
        await this.markReauthRequired(input.accountId).catch(() => {});
        throw new AccountTransportAcquireError('Token refresh failed; reauthentication required', 'no_active_account');
      } finally {
        this.refreshInFlight.delete(input.accountId);
      }
    })();

    this.refreshInFlight.set(input.accountId, refreshPromise);
    return refreshPromise;
  }

  private async persistCredential(
    pub: AccountPublic,
    env: CredentialEnvelope,
    account: AccountTransportAccount,
    cas?: { expectedPublicRaw: string; expectedEnvelopeRaw: string | null },
  ): Promise<void> {
    const removalBarrierRef = this.accountRemovalBarrierRefs.get(pub.accountId);
    await this.assertAccountOwnerClaim(pub.accountId, account.ownerScopeRef);
    if (await this.isAccountRemoved(pub.accountId)) {
      throw new Error(`Account '${pub.accountId}' has been removed`);
    }
    const {
      accessToken: _accessToken,
      refreshToken: _refreshToken,
      expiresAt: _expiresAt,
      ...persistedAccount
    } = account;
    const publicRecord: AccountPublicRecord = {
      ...pub,
      account: persistedAccount,
      ...(removalBarrierRef ? { removalBarrierRef } : {}),
    };
    const envJson = JSON.stringify(env);
    const pubJson = JSON.stringify(publicRecord);
    await this.assertAccountOwnerClaim(pub.accountId, account.ownerScopeRef);
    if (cas && this.keyring.compareAndSetSecrets) {
      const committed = await this.keyring.compareAndSetSecrets([
        { key: `sentropic-llm-mesh:${pub.accountId}:envelope`, expected: cas.expectedEnvelopeRaw, secret: envJson },
        { key: `sentropic-llm-mesh:${pub.accountId}:public`, expected: cas.expectedPublicRaw, secret: pubJson },
      ]);
      if (!committed) throw new ExternalCredentialConflictError();
      this.persistedEnvelopeRaw.set(pub.accountId, envJson);
      this.persistedPublicRaw.set(pub.accountId, pubJson);
    } else {
      await this.keyring.setSecret(`sentropic-llm-mesh:${pub.accountId}:envelope`, envJson);
      await this.assertAccountOwnerClaim(pub.accountId, account.ownerScopeRef);
      await this.writePublicRecord(pub.accountId, pubJson);
      this.persistedEnvelopeRaw.set(pub.accountId, envJson);
    }
    if (await this.isAccountRemoved(pub.accountId)) {
      await this.cleanupRemovedPersistence(pub.accountId, removalBarrierRef);
      throw new Error(`Account '${pub.accountId}' has been removed`);
    }
    await this.assertAccountOwnerClaim(pub.accountId, account.ownerScopeRef);
    await this.appendAccountIndex(pub.accountId);
    if (await this.isAccountRemoved(pub.accountId)) {
      await this.cleanupRemovedPersistence(pub.accountId, removalBarrierRef);
      throw new Error(`Account '${pub.accountId}' has been removed`);
    }
  }

  private async appendAccountIndex(accountId: string): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const rawIndex = await this.keyring.getSecret(LocalAccountTransportService.accountIndexKey);
      const accountIds = this.parseAccountIndex(rawIndex);
      if (accountIds.includes(accountId)) return;
      accountIds.push(accountId);
      const next = JSON.stringify(accountIds);
      if (!this.keyring.compareAndSetSecret) {
        await this.keyring.setSecret(LocalAccountTransportService.accountIndexKey, next);
        return;
      }
      if (await this.keyring.compareAndSetSecret(LocalAccountTransportService.accountIndexKey, rawIndex, next)) {
        return;
      }
    }
    throw new ExternalCredentialConflictError();
  }

  private async writePublicRecord(
    accountId: string,
    value: string,
    requireCas = false,
    direct?: DirectGrantSnapshot,
  ): Promise<void> {
    // A fence must land after every earlier route write, even one already in the keyring.
    const previous = this.publicWrites.get(accountId) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      const key = `sentropic-llm-mesh:${accountId}:public`;
      const expected = this.persistedPublicRaw.get(accountId);
      if (direct) {
        // Two rotations can have identical public bytes. Fence only the exact grant we loaded.
        const ok = await this.keyring.compareAndSetSecrets?.(
          [{ key, expected: direct.publicRaw, secret: value }],
          [{ key: `sentropic-llm-mesh:${accountId}:envelope`, expected: direct.envelopeRaw }],
        );
        if (!ok) throw new ExternalCredentialConflictError();
      } else if (requireCas && this.keyring.compareAndSetSecret && expected !== undefined) {
        const ok = await this.keyring.compareAndSetSecret(key, expected, value);
        if (!ok) throw new ExternalCredentialConflictError();
      } else {
        await this.keyring.setSecret(key, value);
      }
      this.persistedPublicRaw.set(accountId, value);
    });
    this.publicWrites.set(accountId, pending);
    try {
      await pending;
    } finally {
      if (this.publicWrites.get(accountId) === pending) this.publicWrites.delete(accountId);
    }
  }

  private async persistAccountState(account: AccountTransportAccount, restoreBeforeRequest = false): Promise<void> {
    await this.assertAccountOwnerClaim(account.accountId, account.ownerScopeRef);
    if (await this.isAccountRemoved(account.accountId)) return;
    const key = `sentropic-llm-mesh:${account.accountId}:public`;
    const raw = await this.keyring.getSecret(key);
    if (!raw) return;
    const known = this.persistedPublicRaw.get(account.accountId);
    const attemptedFence = restoreBeforeRequest ? this.attemptedFenceRaw.get(account.accountId) : undefined;
    if (known !== undefined && raw !== known && raw !== attemptedFence) return;
    if (restoreBeforeRequest) this.attemptedFenceRaw.delete(account.accountId);
    try {
      const current = JSON.parse(raw) as Partial<AccountPublicRecord>;
      if (!current.account) return;
      const {
        accessToken: _accessToken,
        refreshToken: _refreshToken,
        expiresAt: _expiresAt,
        ...persistedAccount
      } = account;
      if (await this.isAccountRemoved(account.accountId)) return;
      // Route outcomes must not clear the durable no-replay fence during rotation.
      if (!restoreBeforeRequest && this.refreshInFlight.has(account.accountId)
        && account.status !== 'reauth_required') return;
      const nextJson = JSON.stringify({
        ...current,
        status: account.status ?? current.status,
        updatedAt: new Date().toISOString(),
        account: persistedAccount,
      });
      if (restoreBeforeRequest && attemptedFence && raw === attemptedFence) {
        this.persistedPublicRaw.set(account.accountId, raw);
      }
      await this.writePublicRecord(account.accountId, nextJson, true);
    } catch {
      // A corrupt public record or concurrent external update remains fail-closed.
    }
  }

  private parseAccountIndex(raw: string | null): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : [];
    } catch {
      return [];
    }
  }

  private requireOwnerScope(ownerScope: string): string {
    const scope = ownerScope.trim();
    if (!scope) throw new Error('ownerScope is required');
    return scope;
  }

  private removalKey(accountId: string): string {
    return `sentropic-llm-mesh:${accountId}:removed`;
  }

  private ownerClaimKey(accountId: string): string {
    return `sentropic-llm-mesh:${accountId}:owner`;
  }

  private async readOwnerClaim(accountId: string): Promise<AccountOwnerClaim | null> {
    const raw = await this.keyring.getSecret(this.ownerClaimKey(accountId));
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as Partial<AccountOwnerClaim>;
      if (
        value.v !== 1
        || value.accountId !== accountId
        || typeof value.ownerScopeRef !== 'string'
        || !value.ownerScopeRef
      ) throw new Error('invalid owner claim');
      return value as AccountOwnerClaim;
    } catch {
      throw new Error(`Account '${accountId}' owner claim is corrupt`);
    }
  }

  private async claimAccountOwner(accountId: string, ownerScopeRef: string): Promise<void> {
    if (!this.keyring.setSecretIfAbsent) {
      throw new Error('Keyring adapter does not support atomic account owner claims');
    }
    const claim: AccountOwnerClaim = { v: 1, accountId, ownerScopeRef };
    const created = await this.keyring.setSecretIfAbsent(
      this.ownerClaimKey(accountId),
      JSON.stringify(claim),
    );
    const durableClaim = created ? claim : await this.readOwnerClaim(accountId);
    if (!durableClaim || durableClaim.ownerScopeRef !== ownerScopeRef) {
      throw new Error(`Account '${accountId}' belongs to another owner scope`);
    }
    this.claimedOwnerScopes.set(accountId, ownerScopeRef);
  }

  private async assertAccountOwnerClaim(
    accountId: string,
    ownerScopeRef?: string,
  ): Promise<void> {
    const claim = await this.readOwnerClaim(accountId);
    if (!claim) {
      if (this.claimedOwnerScopes.has(accountId)) {
        throw new Error(`Account '${accountId}' owner claim is missing`);
      }
      return;
    }
    if (!ownerScopeRef || claim.ownerScopeRef !== ownerScopeRef) {
      throw new Error(`Account '${accountId}' belongs to another owner scope`);
    }
  }

  private async readRemovalTombstone(accountId: string): Promise<AccountRemovalTombstone | null> {
    const raw = await this.keyring.getSecret(this.removalKey(accountId));
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as Partial<AccountRemovalTombstone>;
      if (
        value.v !== 1
        || value.accountId !== accountId
        || typeof value.ownerScopeRef !== 'string'
        || !value.ownerScopeRef
        || typeof value.removedAt !== 'string'
      ) return null;
      return value as AccountRemovalTombstone;
    } catch {
      return null;
    }
  }

  private async isAccountRemoved(accountId: string): Promise<boolean> {
    const tombstone = await this.readRemovalTombstone(accountId);
    if (!tombstone) return false;
    return this.accountRemovalBarrierRefs.get(accountId) !== tombstone.removedAt;
  }

  private async isPublicRecordRemoved(record: AccountPublicRecord): Promise<boolean> {
    const tombstone = await this.readRemovalTombstone(record.accountId);
    if (!tombstone) return false;
    return record.account.ownerScopeRef !== tombstone.ownerScopeRef
      || record.removalBarrierRef !== tombstone.removedAt;
  }

  private async isPublicRecordOwnerClaimValid(record: AccountPublicRecord): Promise<boolean> {
    const claim = await this.readOwnerClaim(record.accountId);
    return !claim || claim.ownerScopeRef === record.account.ownerScopeRef;
  }

  private async removalBarrierForEnrollment(
    accountId: string,
    ownerScopeRef: string,
  ): Promise<string | undefined> {
    const existing = await this.readPublicRecord(accountId);
    if (existing && existing.account.ownerScopeRef !== ownerScopeRef) {
      throw new Error(`Account '${accountId}' belongs to another owner scope`);
    }
    await this.claimAccountOwner(accountId, ownerScopeRef);
    const confirmed = await this.readPublicRecord(accountId);
    if (confirmed && confirmed.account.ownerScopeRef !== ownerScopeRef) {
      throw new Error(`Account '${accountId}' belongs to another owner scope`);
    }
    const tombstone = await this.readRemovalTombstone(accountId);
    if (!tombstone) return undefined;
    if (tombstone.ownerScopeRef !== ownerScopeRef) {
      throw new Error(`Account '${accountId}' belongs to another owner scope`);
    }
    return tombstone.removedAt;
  }

  private nextRemovalTimestamp(previous?: string): string {
    const previousMs = previous ? Date.parse(previous) : Number.NaN;
    return new Date(Math.max(Date.now(), Number.isFinite(previousMs) ? previousMs + 1 : 0))
      .toISOString();
  }

  private async cleanupRemovedPersistence(
    accountId: string,
    attemptedBarrierRef?: string,
  ): Promise<void> {
    const current = await this.readPublicRecord(accountId);
    if (current && !(await this.isPublicRecordRemoved(current))) return;
    if (!current || current.removalBarrierRef === attemptedBarrierRef) {
      await this.keyring.deleteSecret(`sentropic-llm-mesh:${accountId}:envelope`);
      await this.keyring.deleteSecret(`sentropic-llm-mesh:${accountId}:public`);
      await this.keyring.deleteSecret(this.seatRecordKey(accountId));
    }
  }

  private parsePublicRecord(accountId: string, raw: string): AccountPublicRecord | null {
    try {
      const record = JSON.parse(raw) as Partial<AccountPublicRecord>;
      if (
        record.accountId !== accountId
        || typeof record.providerId !== 'string'
        || typeof record.status !== 'string'
        || typeof record.createdAt !== 'string'
        || typeof record.updatedAt !== 'string'
        || !record.account
      ) return null;
      return record as AccountPublicRecord;
    } catch {
      return null;
    }
  }

  private async readPublicRecord(accountId: string): Promise<AccountPublicRecord | null> {
    const raw = await this.keyring.getSecret(`sentropic-llm-mesh:${accountId}:public`);
    return raw ? this.parsePublicRecord(accountId, raw) : null;
  }

  private restoreCredential(
    record: Pick<AccountPublicRecord, 'account' | 'removalBarrierRef'> & { updatedAt?: string },
    envelope: CredentialEnvelope, publicRaw: string, envelopeRaw: string,
  ): void {
    const { accountId } = envelope;
    const account = { ...record.account, accessToken: envelope.accessToken,
      refreshToken: envelope.refreshToken, expiresAt: envelope.expiresAt };
    const cached = this.accountsMap.get(accountId);
    if (cached) {
      // Active leases close over the coordinator's object. A rotation is not a removal.
      Object.assign(cached, account);
      this.credentialVersions.set(accountId, envelope.authClientConfigVersion);
      if (record.removalBarrierRef) this.accountRemovalBarrierRefs.set(accountId, record.removalBarrierRef);
      else this.accountRemovalBarrierRefs.delete(accountId);
    } else {
      this.registerAccount(account, envelope.authClientConfigVersion, record.removalBarrierRef);
    }
    // Use the last persisted issuance, not the enrollment age, for the proactive window.
    const issuedAtMs = record.updatedAt ? Date.parse(record.updatedAt) : Number.NaN;
    if (Number.isFinite(issuedAtMs)) this.credentialIssuedAtMs.set(accountId, issuedAtMs);
    this.persistedPublicRaw.set(accountId, publicRaw);
    this.persistedEnvelopeRaw.set(accountId, envelopeRaw);
  }

  private async restorePersistedAccounts(): Promise<void> {
    for (const accountId of [...this.accountsMap.keys()]) {
      const account = this.accountsMap.get(accountId);
      const ownerClaim = await this.readOwnerClaim(accountId);
      const ownerClaimMismatch = ownerClaim
        && ownerClaim.ownerScopeRef !== account?.ownerScopeRef;
      if (!ownerClaimMismatch && !(await this.isAccountRemoved(accountId))) continue;
      this.evictCachedAccount(accountId);
    }
    const rawIndex = await this.keyring.getSecret(LocalAccountTransportService.accountIndexKey);
    for (const accountId of this.parseAccountIndex(rawIndex)) {
      if (this.accountsMap.has(accountId) || this.pendingClaudeAccounts.has(accountId)) continue;
      const publicRaw = await this.keyring.getSecret(`sentropic-llm-mesh:${accountId}:public`);
      const envelopeRaw = await this.keyring.getSecret(`sentropic-llm-mesh:${accountId}:envelope`);
      if (!publicRaw || !envelopeRaw) continue;
      try {
        const publicRecord = JSON.parse(publicRaw) as Partial<AccountPublicRecord>;
        const envelope = JSON.parse(envelopeRaw) as CredentialEnvelope;
        if (!publicRecord.account || envelope.accountId !== accountId) continue;
        const tombstone = await this.readRemovalTombstone(accountId);
        if (tombstone && (
          publicRecord.account.ownerScopeRef !== tombstone.ownerScopeRef
          || publicRecord.removalBarrierRef !== tombstone.removedAt
        )) continue;
        const migrateLegacyOwner = !publicRecord.account.ownerScopeRef
          && publicRecord.account.transportProviderId === 'cloud-code'
          && this.legacyAccountOwnerScopeRef;
        const restoredAccount = {
          ...publicRecord.account,
          ...(migrateLegacyOwner
            ? { ownerScopeRef: this.legacyAccountOwnerScopeRef }
            : {}),
        };
        let ownerClaim = await this.readOwnerClaim(accountId);
        if (
          ownerClaim
          && restoredAccount.ownerScopeRef
          && ownerClaim.ownerScopeRef !== restoredAccount.ownerScopeRef
        ) continue;
        if (restoredAccount.ownerScopeRef && !ownerClaim) {
          await this.claimAccountOwner(accountId, restoredAccount.ownerScopeRef);
          ownerClaim = await this.readOwnerClaim(accountId);
        }
        // A concurrent load or enrollment may have published a newer grant during the reads.
        if (this.accountsMap.has(accountId) || this.pendingClaudeAccounts.has(accountId)
          || this.refreshInFlight.has(accountId)) continue;
        if (typeof envelope.museDeviceAccessToken === 'string' && envelope.museDeviceAccessToken) {
          this.museDeviceGrants.set(accountId, envelope.museDeviceAccessToken);
        }
        const targetProviderId = restoredAccount.transportProviderId === 'cloud-code'
          && restoredAccount.targetProviderId === 'google' ? 'gemini' : restoredAccount.targetProviderId;
        this.restoreCredential({ ...publicRecord, account: { ...restoredAccount, targetProviderId } },
          envelope, publicRaw, envelopeRaw);
        if (ownerClaim && ownerClaim.ownerScopeRef === restoredAccount.ownerScopeRef) {
          this.claimedOwnerScopes.set(accountId, ownerClaim.ownerScopeRef);
        }
        if (migrateLegacyOwner && restoredAccount.ownerScopeRef) {
          await this.writePublicRecord(accountId, JSON.stringify({ ...publicRecord, account: restoredAccount }));
        }
      } catch {
        // Ignore incomplete/corrupt entries; another active account may still be usable.
      }
    }
  }

  private async markReauthRequired(
    accountId: string,
    reason: ReauthAlertReason = 'refresh-failed',
  ): Promise<void> {
    const account = this.accountsMap.get(accountId);
    if (account) {
      account.status = 'reauth_required';
      // The in-memory flip is the source of truth; a keyring outage must
      // not swallow the owner alert.
      try {
        await this.persistAccountState(account);
      } catch {
        // The persist retries on the next tick; the alert goes out now.
      }
      await this.emitReauthAlert(account, reason);
    }
  }

  /** Secret-free custody event for an account (diagnostic ref only). */
  private buildCustodyAlertEvent(
    account: AccountTransportAccount,
    reason: ReauthAlertReason,
  ): ReauthAlertEvent {
    const rawExpiry = account.expiresAt;
    const parsedExpiry = typeof rawExpiry === 'string' && rawExpiry
      ? Date.parse(rawExpiry)
      : Number.NaN;
    return {
      at: new Date(this.nowMs()).toISOString(),
      ownerScopeRef: account.ownerScopeRef ?? '',
      transportProviderId: String(account.transportProviderId),
      accountRef: this.diagnosticAccountRef(account.accountId),
      ...(Number.isFinite(parsedExpiry) && parsedExpiry <= this.nowMs()
        ? { expiredAt: new Date(parsedExpiry).toISOString() }
        : {}),
      ...(reason === 'expiring-no-grant' && Number.isFinite(parsedExpiry) && parsedExpiry > this.nowMs()
        ? { expiresAt: new Date(parsedExpiry).toISOString() }
        : {}),
      reason,
    };
  }

  /**
   * Emit the D4 reauth alert once per reauth_required epoch. The event is
   * secret-free (diagnostic account ref only); a throwing sink never breaks
   * the custodian. A fresh `active` status clears the epoch.
   */
  private async emitReauthAlert(
    account: AccountTransportAccount,
    reason: ReauthAlertReason,
  ): Promise<void> {
    if (this.alertedReauth.has(account.accountId)) return;
    this.alertedReauth.add(account.accountId);
    const sink = this.serviceOptions.reauthAlert;
    if (!sink) return;
    try {
      await sink.notifyReauthRequired(this.buildCustodyAlertEvent(account, reason));
    } catch {
      // Alert delivery never breaks custody; the status persists and the
      // next cycle retries the alert after clearing a stale epoch entry.
      this.alertedReauth.delete(account.accountId);
    }
  }

  /**
   * Warn once per enrollment that a grant-less credential is about to
   * expire. Re-enrollment is the only rotation path, so the warning opens
   * the plannable window the expiry flip alone cannot give. It uses its own
   * epoch: the later `expired-no-grant` flip must still alert.
   */
  private async emitExpiringNoGrantWarning(
    account: AccountTransportAccount,
  ): Promise<void> {
    if (this.warnedExpiringNoGrant.has(account.accountId)) return;
    this.warnedExpiringNoGrant.add(account.accountId);
    const sink = this.serviceOptions.reauthAlert;
    if (!sink) return;
    try {
      await sink.notifyReauthRequired(this.buildCustodyAlertEvent(account, 'expiring-no-grant'));
    } catch {
      // A throwing sink retries on the next cycle, like the reauth alert.
      this.warnedExpiringNoGrant.delete(account.accountId);
    }
  }

  /**
   * Proactive custodian cycle (Lot 1): refresh every mesh-managed account
   * inside its skew window before expiry, flip `reauth_required` early on
   * definitive refresh failure and alert (D4). Only provably unconsumed
   * failures defer without flipping: explicit 429/5xx token-endpoint
   * responses and typed local preparation failures. Timeouts, resets,
   * mint/persistence failures after a possible rotation, and unknown shapes
   * flip fail-closed: the grant may already be consumed.
   *
   * Externally custodied seats never refresh here and are skipped; an
   * unknown or elapsed expiry reads reauth-required (it awaits the next
   * import) without flipping a status the custodian never owns. A
   * CLI-imported Muse credential carries no refresh grant yet IS renewable
   * (the mesh re-reads the CLI store), so it follows the grant path. Static
   * keys with no refresh grant (Vibe long-lived keys, Muse direct keys)
   * are skipped: their rotation path is re-enrollment, not refresh. They
   * warn once inside the refresh window (`expiring-no-grant`, with the
   * upcoming expiry in the report) and flip on expiry.
   */
  async runCustodianRefreshCycle(): Promise<CustodianRefreshReport> {
    await this.restorePersistedAccounts();
    const now = this.nowMs();
    const policy = sanitizeCustodianRefreshPolicy(this.serviceOptions.refreshPolicy);
    const accounts: CustodianAccountReport[] = [];
    let refreshed = 0;
    for (const account of [...this.accountsMap.values()]) {
      const base = {
        accountRef: this.diagnosticAccountRef(account.accountId),
        transportProviderId: String(account.transportProviderId),
        ownerScopeRef: account.ownerScopeRef ?? '',
      };
      const expiredAt = typeof account.expiresAt === 'string' && account.expiresAt
        ? Date.parse(account.expiresAt)
        : Number.NaN;
      const expired = Number.isFinite(expiredAt) && expiredAt <= now;
      if (isExternalSeatAccount(account)) {
        // Mirrors the route directory: an expired external projection reads
        // reauth-required (it awaits the next import), without flipping a
        // status the custodian never owns or alerting the owner. An unknown
        // expiry is not infinite validity: it reads reauth-required too.
        const unknownExpiry = !Number.isFinite(expiredAt);
        accounts.push({ ...base, action: 'skipped-external',
          readiness: expired || unknownExpiry ? 'reauth-required' : 'ready',
          ...(expired ? { expiredAt: new Date(expiredAt).toISOString() } : {}) });
        continue;
      }
      if (account.status === 'reauth_required') {
        const hasRenewableGrant = !!account.refreshToken || this.museDeviceGrants.has(account.accountId);
        const reason: ReauthAlertReason = !hasRenewableGrant && expired
          ? 'expired-no-grant'
          : 'refresh-failed';
        await this.emitReauthAlert(account, reason);
        accounts.push({ ...base, action: 'already-reauth', readiness: 'reauth-required',
          ...(expired ? { expiredAt: new Date(expiredAt).toISOString() } : {}) });
        continue;
      }
      // A CLI-imported Muse credential carries no refresh grant, yet it IS
      // renewable: mesh refresh re-reads the CLI store and re-mints (same
      // wire as the acquire path). A device-flow Muse seat with a stored
      // dca token is likewise renewable via re-mint. Only direct-billed
      // Muse keys (`auth_type: 'api_key'`, no CLI store) are truly grant-less.
      const metadata = account.metadata as Record<string, unknown> | undefined;
      const isMuseDirectKey = metadata?.['auth_type'] === 'api_key';
      const museCliRefreshable = account.transportProviderId === 'muse'
        && !isMuseDirectKey && !isDeviceFlowSeatAccount(account);
      const museDeviceRenewable = isDeviceFlowSeatAccount(account)
        && this.museDeviceGrants.has(account.accountId);
      if (!account.refreshToken?.trim() && !museCliRefreshable && !museDeviceRenewable) {
        // No renewable grant: an expired credential cannot recover on its
        // own, so it flips to reauth_required and alerts (planned
        // re-enrollment). An unexpired one stays ready and warns once inside
        // the refresh window, with the upcoming expiry exposed for planning.
        if (expired) {
          await this.markReauthRequired(account.accountId, 'expired-no-grant');
          accounts.push({ ...base, action: 'expired-no-grant', readiness: 'reauth-required',
            expiredAt: new Date(expiredAt).toISOString() });
          continue;
        }
        if (!Number.isFinite(expiredAt)) {
          // Grant-less and dateless: nothing can schedule or heal this
          // credential; it reads not-ready until re-enrollment records one.
          accounts.push({ ...base, action: 'skipped-no-expiry', readiness: 'reauth-required' });
          continue;
        }
        const upcomingExpiry = new Date(expiredAt).toISOString();
        accounts.push({ ...base, action: 'skipped-no-grant', readiness: 'ready',
          expiresAt: upcomingExpiry });
        const issuedAtMs = this.credentialIssuedAtMs.get(account.accountId);
        if (shouldRefreshProactively({ expiresAtMs: expiredAt,
          ...(issuedAtMs !== undefined && Number.isFinite(issuedAtMs) ? { issuedAtMs } : {}),
          nowMs: now }, policy)) {
          await this.emitExpiringNoGrantWarning(account);
        }
        continue;
      }
      if (!Number.isFinite(expiredAt)) {
        // No scheduled expiry: a device-flow Muse seat with unknown key
        // lifetime stays ready and is validated on use (401/403 re-mints or
        // flips). Other grant types cannot schedule a renewal and read
        // not-ready until a successful acquire-time refresh records one.
        // No flip: routing still serves the live credential.
        const unknownReady = isDeviceFlowSeatAccount(account) && museDeviceRenewable;
        accounts.push({ ...base, action: 'skipped-no-expiry',
          readiness: unknownReady ? 'ready' : 'reauth-required' });
        continue;
      }
      const issuedAtMs = this.credentialIssuedAtMs.get(account.accountId);
      if (!shouldRefreshProactively({ expiresAtMs: expiredAt,
        ...(issuedAtMs !== undefined && Number.isFinite(issuedAtMs) ? { issuedAtMs } : {}), nowMs: now }, policy)) {
        accounts.push({ ...base, action: 'skipped-healthy', readiness: 'ready' });
        continue;
      }
      if (this.refreshInFlight.has(account.accountId)) {
        // A refresh is already running for this account; report its pending
        // state instead of stacking another one or claiming it is healthy.
        accounts.push({ ...base, action: 'refresh-in-flight', readiness: 'ready' });
        continue;
      }
      try {
        const version = this.credentialVersions.get(account.accountId) ?? 'v1.0.0';
        await this.refreshToken({
          accountId: account.accountId,
          refreshToken: account.refreshToken ?? undefined,
          credentialVersion: version,
          ...(museDeviceRenewable ? { museDeviceAccessToken: this.museDeviceGrants.get(account.accountId) } : {}),
        });
        this.alertedReauth.delete(account.accountId);
        this.warnedExpiringNoGrant.delete(account.accountId);
        refreshed += 1;
        accounts.push({ ...base, action: 'refreshed', readiness: 'ready' });
      } catch (error) {
        // A deferred failure never flipped the status and never alerted: the
        // grant is still live, the next tick retries.
        if (error instanceof RefreshDeferredError) {
          accounts.push({ ...base, action: 'refresh-deferred-retry', readiness: 'ready',
            ...(expired ? { expiredAt: new Date(expiredAt).toISOString() } : {}) });
          continue;
        }
        // refreshToken() already flipped the status and alerted; ensure the
        // alert epoch is recorded even when the persist raced. The widened
        // read defeats the early-continue narrowing above, by design.
        const statusAfterRefresh: string | undefined = account.status;
        if (statusAfterRefresh === 'reauth_required' && !this.alertedReauth.has(account.accountId)) {
          await this.emitReauthAlert(account, 'refresh-failed');
        }
        accounts.push({ ...base, action: 'refresh-failed-reauth', readiness: 'reauth-required',
          ...(expired ? { expiredAt: new Date(expiredAt).toISOString() } : {}) });
      }
    }
    return {
      at: new Date(now).toISOString(),
      checked: accounts.length,
      refreshed,
      reauthRequired: accounts.filter((entry) => entry.readiness === 'reauth-required').length,
      accounts,
    };
  }

  /**
   * Start the custodian loop: an immediate cycle, then one every `intervalMs`
   * with a small random stagger (two replicas started together must not fire
   * in lockstep on single-use refresh grants). Ticks never overlap; the timer
   * is unref'd so it cannot hold the process open.
   *
   * The host MUST run exactly one loop per owner scope: this library holds no
   * distributed lock, so two live loops would race on rotating grants
   * (multi-replica custody belongs to the Lot 2 host). Cycle and
   * report-listener failures surface through `onError`; without it a dead
   * keyring would tick silently.
   *
   * Returns a stop function; `stopCustodianLoop()` stops it as well.
   */
  startCustodianLoop(
    intervalMs: number,
    onReport?: (report: CustodianRefreshReport) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    this.stopCustodianLoop();
    const everyMs = Number.isFinite(intervalMs) && intervalMs > 0
      ? Math.max(1_000, Math.floor(intervalMs))
      : 60_000;
    const generation = (this.custodianLoopGeneration += 1);
    const live = (): boolean => generation === this.custodianLoopGeneration;
    const tick = async (): Promise<void> => {
      if (this.custodianTickInFlight) return;
      this.custodianTickInFlight = true;
      try {
        const report = await this.runCustodianRefreshCycle();
        try {
          onReport?.(report);
        } catch (error) {
          onError?.(error);
        }
      } catch (error) {
        // A failed cycle never kills the loop; the next tick retries.
        onError?.(error);
      } finally {
        this.custodianTickInFlight = false;
      }
    };
    const staggerMs = (): number =>
      everyMs + Math.floor(Math.random() * Math.min(everyMs * 0.1, 30_000));
    const schedule = (delayMs: number): void => {
      const timer = setTimeout(() => {
        if (!live()) return;
        void tick().finally(() => {
          if (live()) schedule(staggerMs());
        });
      }, delayMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.custodianTimer = timer;
    };
    // Immediate first cycle: readiness is reported at boot, not after one
    // idle interval.
    void tick().finally(() => {
      if (live()) schedule(staggerMs());
    });
    return () => this.stopCustodianLoop();
  }

  stopCustodianLoop(): void {
    this.custodianLoopGeneration += 1;
    if (this.custodianTimer) {
      clearTimeout(this.custodianTimer);
      this.custodianTimer = null;
    }
  }
}
