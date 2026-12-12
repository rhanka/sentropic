// R24 replay-guard contract. A verified proof is built by the trusted
// verification adapter from authenticated claims (never caller-supplied
// identifiers plus an `isVerified` flag). Fail closed: no local fallback.

export type ReplayOutcome = 'accepted' | 'replay' | 'expired' | 'invalid' | 'unavailable';

export interface ReplayDecision {
  readonly outcome: ReplayOutcome;
  readonly domain: string;
  /** Set on `accepted`: the stored ledger expiry for this proof. */
  readonly expiresAtIso?: string;
}

export interface ReplayPolicy {
  /** Stable protocol-defined uniqueness namespace (never route or body). */
  readonly domain: string;
  /** Signed acceptance window in seconds; default 300 (design §3.4). */
  readonly windowSec?: number;
  /** Retention beyond `signedAt + window`; default 30 seconds. */
  readonly safetyMarginSec?: number;
  /** Refuse new admissions for a principal at this many live entries. */
  readonly maxLiveEntriesPerPrincipal?: number;
  /** Refuse new admissions for a domain at this many live entries (all principals). */
  readonly maxLiveEntriesGlobal?: number;
  /** Bound on every identifier length; default 512 chars. */
  readonly maxIdentifierLength?: number;
}

export interface ResolvedReplayPolicy {
  readonly domain: string;
  readonly windowMs: number;
  readonly safetyMarginMs: number;
  readonly maxLiveEntriesPerPrincipal?: number;
  readonly maxLiveEntriesGlobal?: number;
  readonly maxIdentifierLength: number;
}

export interface PeriodicPurgeHandle {
  stop(): void;
}

export interface VerifiedReplayProof {
  readonly tenantId: string;
  readonly meshId: string;
  readonly domain: string;
  /** Canonical authenticated signer identity (raw; hashed by the guard). */
  readonly principalId: string;
  /** Only its fixed-size digest is stored, never the raw nonce. */
  readonly nonceId: string;
  /** Signed client time, ISO-8601 UTC. Expiry derives from this value. */
  readonly signedAtIso: string;
}

/** Dialect-neutral session surface (`?` placeholders), as in node-enrolment. */
export interface ReplaySqlSession {
  all(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>;
}

export interface ReplayMetricsSnapshot {
  /** Decision counters keyed `<domain>:<outcome>`; no identifier labels. */
  readonly decisions: Readonly<Record<string, number>>;
  readonly liveEntries: number;
  readonly purgeLagSeconds: number;
  readonly ready: boolean;
  /** Bounded duration histogram of public consumption calls, bucket -> count. */
  readonly durationBucketsMs: Readonly<Record<string, number>>;
  /** Bounded duration histogram of purge runs, never mixed with consumption. */
  readonly purgeDurationBucketsMs: Readonly<Record<string, number>>;
  readonly purgeRuns: number;
  /** Manual and periodic purge runs that ended in failure since start-up. */
  readonly purgeFailures: number;
}

export interface ReplayGuard {
  registerPolicy(policy: ReplayPolicy): void;
  hasPolicy(domain: string): boolean;
  applySchema(): Promise<void>;
  /** Startup gate: resolves only when the ledger is reachable. */
  assertReady(): Promise<void>;
  /** Durably consume a verified proof before serving a protected read. */
  consume(proof: VerifiedReplayProof): Promise<ReplayDecision>;
  /**
   * Consume within the caller's transaction. `accepted` is provisional
   * until that transaction commits; a database error throws
   * ReplayGuardUnavailableError so the caller rolls back.
   */
  consumeInTransaction(tx: ReplaySqlSession, proof: VerifiedReplayProof): Promise<ReplayDecision>;
  withTransaction<T>(operation: (tx: ReplaySqlSession) => Promise<T>): Promise<T>;
  /** Delete only expired rows, in one bounded batch. Returns rows deleted. */
  purgeExpired(options?: { readonly batchSize?: number }): Promise<number>;
  /** Periodic purge entry point (default every 60s); stop() cancels the timer. */
  startPeriodicPurge(options?: { readonly intervalMs?: number; readonly batchSize?: number }): PeriodicPurgeHandle;
  snapshot(): Promise<ReplayMetricsSnapshot>;
}

export class ReplayGuardConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayGuardConfigError';
  }
}

export class ReplayGuardUnavailableError extends Error {
  constructor(message = 'replay guard unavailable', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ReplayGuardUnavailableError';
  }
}

/** Assembly gate: a missing guard refuses startup or protected access. */
export const assertReplayGuardConfigured = (
  guard: ReplayGuard | undefined | null,
): asserts guard is ReplayGuard => {
  if (!guard) throw new ReplayGuardConfigError('replay guard is required but not configured');
};

export const DEFAULT_REPLAY_WINDOW_SEC = 300;
export const DEFAULT_REPLAY_SAFETY_MARGIN_SEC = 30;
export const DEFAULT_REPLAY_MAX_IDENTIFIER_LENGTH = 512;
export const DEFAULT_PURGE_BATCH_SIZE = 500;

export const resolveReplayPolicy = (policy: ReplayPolicy): ResolvedReplayPolicy => {
  if (!policy || typeof policy.domain !== 'string' || policy.domain.length === 0 || policy.domain.length > 128) {
    throw new ReplayGuardConfigError('replay policy requires a bounded domain');
  }
  const windowSec = policy.windowSec ?? DEFAULT_REPLAY_WINDOW_SEC;
  const safetyMarginSec = policy.safetyMarginSec ?? DEFAULT_REPLAY_SAFETY_MARGIN_SEC;
  const maxIdentifierLength = policy.maxIdentifierLength ?? DEFAULT_REPLAY_MAX_IDENTIFIER_LENGTH;
  if (!Number.isFinite(windowSec) || windowSec <= 0) throw new ReplayGuardConfigError('replay windowSec must be positive');
  if (!Number.isFinite(safetyMarginSec) || safetyMarginSec <= 0) throw new ReplayGuardConfigError('replay safetyMarginSec must be positive');
  if (!Number.isInteger(maxIdentifierLength) || maxIdentifierLength <= 0) throw new ReplayGuardConfigError('replay maxIdentifierLength must be a positive integer');
  if (policy.maxLiveEntriesPerPrincipal !== undefined && (!Number.isInteger(policy.maxLiveEntriesPerPrincipal) || policy.maxLiveEntriesPerPrincipal <= 0)) {
    throw new ReplayGuardConfigError('replay maxLiveEntriesPerPrincipal must be a positive integer');
  }
  if (policy.maxLiveEntriesGlobal !== undefined && (!Number.isInteger(policy.maxLiveEntriesGlobal) || policy.maxLiveEntriesGlobal <= 0)) {
    throw new ReplayGuardConfigError('replay maxLiveEntriesGlobal must be a positive integer');
  }
  return {
    domain: policy.domain,
    windowMs: windowSec * 1000,
    safetyMarginMs: safetyMarginSec * 1000,
    maxIdentifierLength,
    ...(policy.maxLiveEntriesPerPrincipal !== undefined ? { maxLiveEntriesPerPrincipal: policy.maxLiveEntriesPerPrincipal } : {}),
    ...(policy.maxLiveEntriesGlobal !== undefined ? { maxLiveEntriesGlobal: policy.maxLiveEntriesGlobal } : {}),
  };
};
