import type {
  AccountTransportAuthMaterial,
  AccountTransportProviderId,
  AuthDescriptor,
} from './auth.js';
import { isExternalSeatAccount, readExternalSeatAuthority } from './external-seat-marker.js';
import type { ModelId, ProviderId } from './providers.js';

export type AccountTransportAccountStatus =
  | 'active'
  | 'cooldown'
  | 'reauth_required'
  | 'disabled';

export type AccountTransportOutcomeStatus =
  | 'success'
  | 'failed'
  | 'rate_limited'
  | 'auth_failed';

export interface AccountTransportAccount {
  accountId: string;
  ownerScopeRef?: string;
  accountLabel?: string | null;
  targetProviderId: ProviderId | (string & {});
  transportProviderId: AccountTransportProviderId | (string & {});
  accessToken: string;
  refreshToken?: string | null;
  expiresAt?: string | null;
  status?: AccountTransportAccountStatus;
  modelIds?: readonly (ModelId | (string & {}))[];
  priority?: number;
  weight?: number;
  cooldownUntil?: Date | string | null;
  headers?: Record<string, string>;
  metadata?: Record<string, unknown>;
  enrollmentCompletedAt?: string;
  /** Classified last outcome note; never a secret. Mirrors API last_error. */
  lastError?: string | null;
  /**
   * Provider-asked retry delay (ms) of the last rate_limited outcome, or null
   * when the provider gave none. Classified outcome note; never a secret.
   */
  lastRateLimitRetryAfterMs?: number | null;
  /**
   * ISO instant the quota (rate-limited) window ends. Tracked independently
   * of `cooldownUntil`: a short sibling rate limit inside a longer
   * non-quota cooldown ends its rate-limited reporting here, while the
   * seat stays in cooldown. Absent on legacy records (note + cooldown).
   */
  rateLimitUntil?: string | null;
  /**
   * ISO instant the provider-asked explicit retry delay ends. A headerless
   * sibling refusal extends the rate window but never erases this earlier
   * explicit ask, so Retry-After keeps decaying against it.
   */
  explicitRetryUntil?: string | null;
}

export interface AccountTransportAcquireInput {
  /** Mesh-internal exact candidate binding; never sourced from gateway ingress. */
  accountId?: string;
  ownerScopeRef?: string;
  targetProviderId: ProviderId | (string & {});
  transportProviderId: AccountTransportProviderId | (string & {});
  modelId?: ModelId | (string & {}) | null;
  workspaceId?: string | null;
  userId?: string | null;
  affinityKey?: string | null;
  requestId?: string | null;
  reservationTtlMs?: number;
  now?: Date | string | number;
  metadata?: Record<string, unknown>;
}

export interface AccountTransportReservation {
  reservationId: string;
  accountId: string;
  leaseId: string;
  expiresAt: string;
}

export interface AccountTransportLease {
  leaseId: string;
  accountId: string;
  affinityKey?: string | null;
  stableSessionId: string;
  createdAt: string;
}

export interface AccountTransportOutcome {
  status: AccountTransportOutcomeStatus;
  requestId?: string | null;
  providerStatusCode?: number;
  retryAfterMs?: number | null;
  quota?: Record<string, unknown>;
  errorCode?: string | null;
  finishedAt?: Date | string | number;
}

export interface AccountTransportAcquisition {
  material: AccountTransportAuthMaterial;
  descriptor: AuthDescriptor;
  lease: AccountTransportLease;
  reservation: AccountTransportReservation;
  runtime: {
    stableSessionId: string;
    headers?: Record<string, string>;
    metadata?: Record<string, unknown>;
  };
  recordOutcome(outcome: AccountTransportOutcome): Promise<void>;
  /** Releases an unfinished reservation without changing account health. */
  release?(): Promise<void>;
  /**
   * Releases the reservation now while keeping a one-shot deferred
   * outcome recorder, for same-account recovery reacquisition under a
   * one-live-acquisition rule. Settle exactly once.
   */
  releaseWithDeferredOutcome?(): Promise<{
    recordOutcome(outcome: AccountTransportOutcome): Promise<void>;
    discard(): Promise<void>;
  }>;
  /**
   * Internal: set by the local account service when acquisition already
   * refreshed this account's credential, so priority recovery does not
   * spend a second refresh on the same request.
   */
  authRefreshedDuringAcquire?: boolean;
}

/**
 * Coordinator that manages account selection, leasing, and cooldown lifecycle.
 * Implementations MUST expire cooldowns (transition `cooldown → active` when
 * `cooldownUntil` has passed) atomically before eligibility checks in `acquire()`.
 */
export interface AccountTransportCoordinator {
  acquire(input: AccountTransportAcquireInput): Promise<AccountTransportAcquisition>;
}

export class AccountTransportAcquireError extends Error {
  constructor(
    message: string,
    /**
     * Machine-readable refusal kind. `'account-removed'` (removal barrier)
     * and `'scope-mismatch'` (owner scope) are hard safety refusals:
     * consumers must branch on this code, never on message text.
     */
    readonly code:
      | 'no_account' | 'no_active_account' | 'access-unavailable'
      | 'account-removed' | 'scope-mismatch',
  ) {
    super(message);
    this.name = 'AccountTransportAcquireError';
  }
}

interface StoredAccount extends AccountTransportAccount {
  status: AccountTransportAccountStatus;
  priority: number;
  weight: number;
  totalAcquisitions: number;
}

interface StoredLease extends AccountTransportLease {
  key?: string;
}

interface StoredReservation extends AccountTransportReservation {
  expiresAtMs: number;
}

const DEFAULT_RESERVATION_TTL_MS = 5 * 60 * 1000;
/**
 * Default cooldown when rate_limited outcome has no retryAfterMs (60 seconds).
 * Shared with the route health layer so a delay-less rate limit recovers on
 * the same schedule everywhere.
 */
export const DEFAULT_COOLDOWN_MS = 60_000;
/**
 * Hard ceiling for a provider-asked cooldown. Outcomes can arrive from any
 * caller (the gateway forwards upstream Retry-After values verbatim), so the
 * coordinator bounds the requested delay itself: a non-finite or oversized
 * retryAfterMs must never overflow `new Date(now + retryMs)` into an
 * Invalid Date that wedges the account in cooldown permanently.
 */
export const MAX_ACCOUNT_COOLDOWN_MS = 15 * 60 * 1_000;

const toDate = (value: Date | string | number | undefined): Date => {
  if (value instanceof Date) {
    return value;
  }

  if (typeof value === 'string' || typeof value === 'number') {
    return new Date(value);
  }

  return new Date();
};

const normalizeOptional = (value: string | null | undefined): string => {
  return value ?? '';
};

const buildLeaseKey = (input: AccountTransportAcquireInput): string | undefined => {
  if (!input.affinityKey) {
    return undefined;
  }

  return [
    normalizeOptional(input.ownerScopeRef),
    normalizeOptional(input.workspaceId),
    input.affinityKey,
    input.targetProviderId,
    input.transportProviderId,
    normalizeOptional(input.modelId),
  ].join('\u001f');
};

/** Parse an optional ISO instant field; NaN when absent or invalid. */
const parseInstantMs = (value: string | null | undefined): number =>
  typeof value === 'string' && value ? Date.parse(value) : Number.NaN;

const isCooldownActive = (account: StoredAccount, now: Date): boolean => {
  if (account.status !== 'cooldown') {
    return false;
  }

  if (!account.cooldownUntil) {
    return true;
  }

  return new Date(account.cooldownUntil).getTime() > now.getTime();
};

const supportsModel = (
  account: StoredAccount,
  modelId: string | null | undefined,
): boolean => {
  return !account.modelIds?.length || !modelId || account.modelIds.includes(modelId);
};

const sanitizeIdPart = (value: string): string => {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'account';
};

export class InMemoryAccountTransportCoordinator implements AccountTransportCoordinator {
  private readonly accounts = new Map<string, StoredAccount>();
  private readonly leases = new Map<string, StoredLease>();
  private readonly reservations = new Map<string, StoredReservation>();
  private leaseSequence = 0;
  private reservationSequence = 0;

  constructor(accounts: readonly AccountTransportAccount[] = []) {
    for (const account of accounts) {
      this.addAccount(account);
    }
  }

  addAccount(account: AccountTransportAccount): AccountTransportAccount {
    const stored: StoredAccount = {
      ...account,
      status: account.status ?? 'active',
      priority: account.priority ?? 0,
      weight: Math.max(account.weight ?? 1, 1),
      totalAcquisitions: 0,
    };
    this.accounts.set(account.accountId, stored);
    // The local account service deliberately retains this exact object. Token
    // refreshes and lifecycle transitions therefore update the executable
    // coordinator state instead of a detached copy.
    return stored;
  }

  removeAccount(accountId: string): boolean {
    const removed = this.accounts.delete(accountId);
    for (const [key, lease] of this.leases) {
      if (lease.accountId === accountId) this.leases.delete(key);
    }
    for (const [key, reservation] of this.reservations) {
      if (reservation.accountId === accountId) this.reservations.delete(key);
    }
    return removed;
  }

  /**
   * Advance time-based lifecycle state without acquiring an account.
   * Returns account ids whose cooldown expired so a durable host can persist
   * the transition before exposing route inventory.
   */
  refreshLifecycle(nowInput?: Date | string | number): readonly string[] {
    const now = toDate(nowInput);
    this.releaseExpiredReservations(now);
    return this.expireCooldowns(now);
  }

  async acquire(input: AccountTransportAcquireInput): Promise<AccountTransportAcquisition> {
    const now = toDate(input.now);
    this.releaseExpiredReservations(now);
    this.expireCooldowns(now);

    const leaseKey = buildLeaseKey(input);
    let existingLease = leaseKey ? this.leases.get(leaseKey) : undefined;
    // Live-probed 2026-09-22 (T16 fallback): when the planner re-routes to a
    // different account under the same affinity key (account-scoped failure),
    // the stale lease shadows the explicit pin and acquire throws instead of
    // serving the surviving account. An explicit accountId pin wins: drop the
    // stale lease so selection + a fresh lease bind the pinned account.
    if (existingLease && leaseKey && input.accountId
      && existingLease.accountId !== input.accountId) {
      this.leases.delete(leaseKey);
      existingLease = undefined;
    }
    const account = existingLease
      ? this.getLeasedAccount(existingLease, input, now)
      : this.selectAccount(input, now);

    if (!account) {
      throw new AccountTransportAcquireError(
        `No active ${input.transportProviderId} account transport for ${input.targetProviderId}`,
        'no_active_account',
      );
    }

    const lease = existingLease ?? this.createLease(input, account, leaseKey, now);
    const reservation = this.createReservation(account.accountId, lease.leaseId, input, now);
    account.totalAcquisitions += 1;

    const material: AccountTransportAuthMaterial = {
      type: 'account-transport',
      provider: account.transportProviderId,
      accessToken: account.accessToken,
      ...(account.refreshToken ? { refreshToken: account.refreshToken } : {}),
      accountId: account.accountId,
      ...(account.accountLabel ? { accountLabel: account.accountLabel } : {}),
      ...(account.expiresAt ? { expiresAt: account.expiresAt } : {}),
      ...(account.headers ? { headers: account.headers } : {}),
      metadata: {
        ...(account.metadata ?? {}),
        leaseId: lease.leaseId,
        stableSessionId: lease.stableSessionId,
      },
    };
    const descriptor: AuthDescriptor = {
      sourceType: 'account-transport',
      accountProviderId: account.transportProviderId,
      accountId: account.accountId,
      ...(account.accountLabel ? { accountLabel: account.accountLabel } : {}),
      ...(account.expiresAt ? { expiresAt: account.expiresAt } : {}),
      hasRefreshToken: Boolean(account.refreshToken),
      metadata: {
        leaseId: lease.leaseId,
        stableSessionId: lease.stableSessionId,
      },
    };

    let outcomeRecorded = false;
    return {
      material,
      descriptor,
      lease,
      reservation,
      runtime: {
        stableSessionId: lease.stableSessionId,
        ...(account.headers ? { headers: account.headers } : {}),
        metadata: {
          accountId: account.accountId,
          leaseId: lease.leaseId,
        },
      },
      recordOutcome: async (outcome) => {
        if (outcomeRecorded) {
          return;
        }
        outcomeRecorded = true;
        this.reservations.delete(reservation.reservationId);
        this.applyOutcome(account, outcome);
      },
      release: async () => {
        if (outcomeRecorded) return;
        outcomeRecorded = true;
        this.reservations.delete(reservation.reservationId);
      },
      releaseWithDeferredOutcome: async () => {
        if (outcomeRecorded) {
          return { recordOutcome: async () => {}, discard: async () => {} };
        }
        outcomeRecorded = true;
        this.reservations.delete(reservation.reservationId);
        let settled = false;
        return {
          recordOutcome: async (outcome) => {
            if (settled) return;
            settled = true;
            this.applyOutcome(account, outcome);
          },
          discard: async () => { settled = true; },
        };
      },
    };
  }

  private getLeasedAccount(
    lease: StoredLease,
    input: AccountTransportAcquireInput,
    now: Date,
  ): StoredAccount | undefined {
    const account = this.accounts.get(lease.accountId);
    if (!account) {
      return undefined;
    }

    return this.isEligible(account, input, now) ? account : undefined;
  }

  private selectAccount(
    input: AccountTransportAcquireInput,
    now: Date,
  ): StoredAccount | undefined {
    const candidates = [...this.accounts.values()]
      .filter((account) => this.isEligible(account, input, now))
      .sort((left, right) => {
        const enrollmentOrder = (Date.parse(right.enrollmentCompletedAt ?? '') || 0)
          - (Date.parse(left.enrollmentCompletedAt ?? '') || 0);
        if (enrollmentOrder !== 0) {
          return enrollmentOrder;
        }

        if (right.priority !== left.priority) {
          return right.priority - left.priority;
        }

        const leftLoad = this.countReservations(left.accountId) / left.weight;
        const rightLoad = this.countReservations(right.accountId) / right.weight;
        if (leftLoad !== rightLoad) {
          return leftLoad - rightLoad;
        }

        if (left.totalAcquisitions !== right.totalAcquisitions) {
          return left.totalAcquisitions - right.totalAcquisitions;
        }

        return left.accountId.localeCompare(right.accountId);
      });

    return candidates[0];
  }

  private isEligible(
    account: StoredAccount,
    input: AccountTransportAcquireInput,
    _now: Date,
  ): boolean {
    return (!input.accountId || account.accountId === input.accountId)
      && (input.ownerScopeRef
        ? account.ownerScopeRef === input.ownerScopeRef
        : account.ownerScopeRef === undefined)
      && account.targetProviderId === input.targetProviderId
      && account.transportProviderId === input.transportProviderId
      && account.status === 'active'
      && supportsModel(account, input.modelId);
  }

  private createLease(
    input: AccountTransportAcquireInput,
    account: StoredAccount,
    key: string | undefined,
    now: Date,
  ): StoredLease {
    this.leaseSequence += 1;
    const leaseId = `lease_${this.leaseSequence.toString(36)}`;
    const lease: StoredLease = {
      leaseId,
      accountId: account.accountId,
      affinityKey: input.affinityKey ?? null,
      stableSessionId: `acct_${sanitizeIdPart(account.accountId)}_${leaseId}`,
      createdAt: now.toISOString(),
      ...(key ? { key } : {}),
    };

    if (key) {
      this.leases.set(key, lease);
    }

    return lease;
  }

  private createReservation(
    accountId: string,
    leaseId: string,
    input: AccountTransportAcquireInput,
    now: Date,
  ): StoredReservation {
    this.reservationSequence += 1;
    const ttlMs = input.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
    const expiresAtMs = now.getTime() + ttlMs;
    const reservation: StoredReservation = {
      reservationId: input.requestId
        ? `reservation_${sanitizeIdPart(input.requestId)}`
        : `reservation_${this.reservationSequence.toString(36)}`,
      accountId,
      leaseId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
    this.reservations.set(reservation.reservationId, reservation);
    return reservation;
  }

  private countReservations(accountId: string): number {
    let count = 0;
    for (const reservation of this.reservations.values()) {
      if (reservation.accountId === accountId) {
        count += 1;
      }
    }
    return count;
  }

  private releaseExpiredReservations(now: Date): void {
    for (const reservation of this.reservations.values()) {
      if (reservation.expiresAtMs <= now.getTime()) {
        this.reservations.delete(reservation.reservationId);
      }
    }
  }

  private expireCooldowns(now: Date): string[] {
    const recovered: string[] = [];
    for (const account of this.accounts.values()) {
      if (account.status === 'cooldown' && !isCooldownActive(account, now)) {
        account.status = 'active';
        account.cooldownUntil = undefined;
        // The rate-limit note dies with its cooldown: a stale provider delay
        // must never survive the expiry into a later cooldown's diagnostic
        // or the persisted record a restart restores.
        account.lastRateLimitRetryAfterMs = undefined;
        account.rateLimitUntil = undefined;
        account.explicitRetryUntil = undefined;
        recovered.push(account.accountId);
      }
    }
    return recovered;
  }

  private applyOutcome(account: StoredAccount, outcome: AccountTransportOutcome): void {
    if (outcome.status === 'rate_limited') {
      // A re-authentication refusal is terminal for the credential: a rate
      // limit recorded by an already-in-flight sibling lease must not flip
      // the seat back to cooldown, returning a broken credential to active
      // once that shorter window expires.
      if (account.status === 'reauth_required') {
        return;
      }
      // Remember whether the provider asked for a specific retry delay so a
      // route diagnostic can carry it; the cooldown itself still falls back
      // to DEFAULT_COOLDOWN_MS when the provider gave none. The delay is
      // validated and clamped: only finite positive values apply, capped at
      // MAX_ACCOUNT_COOLDOWN_MS, so cooldownUntil is always a valid date and
      // the account can never be stuck in cooldown.
      const requestedRetryMs = typeof outcome.retryAfterMs === 'number'
        && Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs > 0
        ? Math.min(Math.ceil(outcome.retryAfterMs), MAX_ACCOUNT_COOLDOWN_MS)
        : null;
      const finishedAt = toDate(outcome.finishedAt);
      const finishedMs = finishedAt.getTime();
      // A concurrent shorter refusal must never truncate an active
      // rate-limit window: the seat recovers at the later instant.
      const existingUntilMs = account.status === 'cooldown' && account.cooldownUntil
        ? new Date(account.cooldownUntil).getTime()
        : Number.NaN;
      const nextUntilMs = finishedMs + (requestedRetryMs ?? DEFAULT_COOLDOWN_MS);
      const hasActiveWindow = account.status === 'cooldown' && Number.isFinite(existingUntilMs)
        && existingUntilMs > finishedMs;
      // The quota window ends independently of the overall cooldown: a
      // short sibling refusal inside a longer non-quota cooldown sets a
      // short rateLimitUntil (rate-limited reporting stops there) while
      // cooldownUntil keeps the longer horizon, and a longer refusal
      // extends the quota window monotonically.
      const existingRateUntilMs = parseInstantMs(account.rateLimitUntil);
      const rateUntilMs = Number.isFinite(existingRateUntilMs)
        ? Math.max(existingRateUntilMs, nextUntilMs)
        : nextUntilMs;
      // The explicit provider delay likewise only ever extends: a
      // headerless sibling (requestedRetryMs null) leaves an earlier
      // explicit ask untouched instead of erasing its Retry-After.
      const existingExplicitUntilMs = parseInstantMs(account.explicitRetryUntil);
      const explicitUntilMs = requestedRetryMs !== null
        ? (Number.isFinite(existingExplicitUntilMs)
          ? Math.max(existingExplicitUntilMs, finishedMs + requestedRetryMs)
          : finishedMs + requestedRetryMs)
        : existingExplicitUntilMs;
      // The note follows the retained quota window: it updates only when
      // this refusal sets or extends that window.
      if (rateUntilMs === nextUntilMs) {
        account.lastRateLimitRetryAfterMs = requestedRetryMs;
      }
      account.rateLimitUntil = new Date(rateUntilMs).toISOString();
      if (Number.isFinite(explicitUntilMs)) {
        account.explicitRetryUntil = new Date(explicitUntilMs).toISOString();
      }
      account.status = 'cooldown';
      account.cooldownUntil = new Date(
        hasActiveWindow ? Math.max(existingUntilMs, nextUntilMs) : nextUntilMs,
      ).toISOString();
      return;
    }

    // Any non-quota outcome clears the rate-limit metadata — unless the
    // quota window itself is still active: a completion from an
    // already-in-flight sibling lease (burst traffic is what triggers
    // 429s) must not strip the note and silence the seat's 429 diagnostic
    // for the rest of the window. Legacy records without rateLimitUntil
    // fall back to the note plus the overall cooldown horizon.
    const finishedMs = toDate(outcome.finishedAt).getTime();
    const rateUntilMs = parseInstantMs(account.rateLimitUntil);
    const rateWindowActive = Number.isFinite(rateUntilMs)
      ? rateUntilMs > finishedMs
      : account.status === 'cooldown'
        && account.lastRateLimitRetryAfterMs !== undefined
        && isCooldownActive(account, toDate(outcome.finishedAt));
    if (!rateWindowActive) {
      account.lastRateLimitRetryAfterMs = undefined;
      account.rateLimitUntil = undefined;
      account.explicitRetryUntil = undefined;
    }
    if (outcome.status === 'auth_failed') {
      // Externally custodied seats never flip to re-authentication: a 401
      // on served external access is classified access-unavailable, keeping
      // status active with the secret and policy retained.
      if (isExternalSeatAccount(account)) {
        const authority = readExternalSeatAuthority(
          account.metadata as Record<string, unknown> | undefined,
        );
        account.lastError =
          `Seat ${authority?.seatRef ?? account.accountId} access-unavailable; awaiting the next imported projection.`;
        // Even though the sibling-preservation above kept the metadata,
        // an auth failure ends the quota reporting here: the external
        // return must not skip the clear the self-custodied path performs.
        account.lastRateLimitRetryAfterMs = undefined;
        account.rateLimitUntil = undefined;
        account.explicitRetryUntil = undefined;
        return;
      }
      account.status = 'reauth_required';
      // A terminal credential failure clears the metadata unconditionally.
      account.lastRateLimitRetryAfterMs = undefined;
      account.rateLimitUntil = undefined;
      account.explicitRetryUntil = undefined;
      return;
    }
  }
}
