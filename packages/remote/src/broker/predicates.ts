import type { BrokerClock, Generation } from './protocol.ts';

/**
 * MONDAY.md r4 §4.3.7 — one authorization predicate per operation class.
 *
 * r4 splits initiation from execution (M1): `acquire-init` mints the ceremony
 * without requiring the grant or lease it creates, `acquire-execute` performs
 * the granted acquire without requiring a pre-existing controller lease, and
 * `recover-init` / `recover-execute` do the same for recovery. The r2 circular
 * predicate (« lease required to acquire a lease ») stays removed.
 *
 * `OWNER` = authenticated owner + tenant/mesh + valid session + transport checks.
 * `AUTHORITY` = current claimed broker generation + qualified clock + unexpired
 * generation authority + completed predecessor barrier + no supersession/drain.
 * `BASE` = OWNER + AUTHORITY + `now < v1ExpiresAtMs` + no effective restrictive
 * latch + no unpersisted restrictive transition + pinned key not revoked +
 * payload bounds.
 */
export type OperationClass =
  | 'observe'
  | 'acquire-init'
  | 'acquire-execute'
  | 'mutate'
  | 'release'
  | 'emergency'
  | 'recover-init'
  | 'recover-execute';

export const operationClasses: readonly OperationClass[] = Object.freeze([
  'observe', 'acquire-init', 'acquire-execute', 'mutate', 'release', 'emergency', 'recover-init', 'recover-execute',
]);

/** Classes that fail closed when PostgreSQL or the audit sink is down. */
export const failClosedClasses: readonly OperationClass[] = Object.freeze([
  'observe', 'acquire-init', 'acquire-execute', 'mutate', 'recover-init', 'recover-execute',
]);

export type PredicateRefusal =
  | 'timebox-expired'
  | 'session-expired'
  | 'killed'
  | 'node-quarantined'
  | 'recovery-required'
  | 'public-key-revoked'
  | 'broker-generation-unconfirmed'
  | 'authority-expired'
  | 'barrier-pending'
  | 'clock-unqualified'
  | 'restrictive-pending'
  | 'step-up-required'
  | 'step-up-pending'
  | 'not-controller'
  | 'lease-expired'
  | 'refused-held'
  | 'lease-too-short'
  | 'not-opted-in'
  | 'stale-incarnation'
  | 'audit-unavailable'
  | 'recovery-unavailable'
  | 'refused-state-changed'
  | 'payload-too-large'
  | 'invalid-origin'
  | 'disallowed-terminal-reply'
  | 'rate-limited'
  | 'invalid-size';

export type PredicateDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PredicateRefusal };

const allow: PredicateDecision = Object.freeze({ ok: true });
const deny = (reason: PredicateRefusal): PredicateDecision => Object.freeze({ ok: false, reason });

/** Everything `BASE` needs, gathered once per frame (r4 §4.3.7). */
export interface BaseContext {
  readonly nowMs: number;
  readonly sessionExpiresAtMs: number;
  readonly v1ExpiresAtMs?: number;
  /** `false` while a latch is set (§4.3.8) or the local fence is unpersisted. */
  readonly controlActive: boolean;
  readonly latch?: 'killed' | 'quarantined' | 'recovery_required' | undefined;
  readonly keyRevoked: boolean;
  /** `false` while the generation is unconfirmed (§4.3.9) or the broker was superseded. */
  readonly brokerGenerationConfirmed: boolean;
  /** AUTHORITY (r4): qualified suspend-aware clock sample available (§4.3.2 M5). */
  readonly clockQualified?: boolean;
  /** AUTHORITY (r4): absolute end of the request-anchored generation-authority window. */
  readonly authorityExpiresAtMs?: number;
  /** AUTHORITY (r4): the 7 s predecessor barrier completed and the watermark committed. */
  readonly barrierComplete?: boolean;
  /** BASE (r4): a restrictive transition is admitted but not yet durably committed. */
  readonly unpersistedRestrictive?: boolean;
}

export function evaluateBase(context: BaseContext): PredicateDecision {
  if (context.keyRevoked) return deny('public-key-revoked');
  if (context.latch === 'killed') return deny('killed');
  if (context.latch === 'quarantined') return deny('node-quarantined');
  if (context.latch === 'recovery_required') return deny('recovery-required');
  if (context.unpersistedRestrictive) return deny('restrictive-pending');
  if (!context.brokerGenerationConfirmed) return deny('broker-generation-unconfirmed');
  if (context.clockQualified === false) return deny('clock-unqualified');
  if (context.authorityExpiresAtMs !== undefined && context.nowMs >= context.authorityExpiresAtMs) {
    return deny('authority-expired');
  }
  if (context.barrierComplete === false) return deny('barrier-pending');
  if (context.v1ExpiresAtMs !== undefined && context.nowMs >= context.v1ExpiresAtMs) return deny('timebox-expired');
  if (context.nowMs >= context.sessionExpiresAtMs) return deny('session-expired');
  return allow;
}

/** Opt-in state of one catalogue row, bound to `(sid, generation, incarnation)`. */
export interface CatalogueRowState {
  readonly sid: string;
  readonly operable: boolean;
  readonly generation?: number | string;
  readonly incarnation?: string;
  /** r4 §4.3.4: the fresh share revision of the current opt-in, when the agent reports one. */
  readonly shareRevision?: string;
}

export interface TerminalTarget {
  readonly sid: string;
  readonly generation: Generation;
  readonly incarnation: string;
  /** r4 §4.3.4: the broker-captured share revision; a stale one is `excluded`. */
  readonly shareRevision?: string;
}

export type OptInLookup =
  | { readonly kind: 'present'; readonly row: CatalogueRowState }
  | { readonly kind: 'absent' }
  /** The sid exists but under another incarnation or generation. */
  | { readonly kind: 'stale' };

export type OptInResolver = (target: TerminalTarget) => OptInLookup;

/**
 * The opt-in predicate: the exact `(sid, generation, incarnation)` must be
 * opted in and operable. A CLI restarted under the same `sid` (new incarnation)
 * or a restarted terminal host (new generation) is not shared until a new
 * `h2a remote on` (§4.3.4). r4: `SHARED` also requires the exact current
 * `shareRevision` — a stale share authorization is `excluded` (wire), never
 * `stale-incarnation`.
 */
export function evaluateOptIn(resolve: OptInResolver, target: TerminalTarget): PredicateDecision {
  const lookup = resolve(target);
  if (lookup.kind === 'absent') return deny('not-opted-in');
  if (lookup.kind === 'stale') return deny('stale-incarnation');
  if (!lookup.row.operable) return deny('not-opted-in');
  const sameGeneration = String(lookup.row.generation ?? '') === String(target.generation);
  if (!sameGeneration || (lookup.row.incarnation ?? '') !== target.incarnation) return deny('stale-incarnation');
  // Exactly the same revision, or none on either side: one that goes or comes is another share.
  if (lookup.row.shareRevision !== target.shareRevision) return deny('not-opted-in');
  return allow;
}

/** Lease facts the mutate predicate needs; `undefined` means no lease is held. */
export interface LeaseState {
  readonly connectionId: string;
  readonly sid: string;
  readonly epoch: number;
  readonly leaseExpiresAtMs: number;
}

export interface MutateContext {
  /** This connection holds the current lease `(connectionId, sid, epoch)`. */
  readonly holdsLease: boolean;
  readonly lease?: LeaseState | undefined;
  readonly currentConnectionId: string;
  readonly nowMs: number;
  readonly payloadOk: boolean;
}

/** §4.3.7 mutate: BASE + opted in + live grant + this connection holds the lease + deadline. */
export function evaluateMutate(base: PredicateDecision, context: MutateContext): PredicateDecision {
  if (!base.ok) return base;
  if (!context.holdsLease || !context.lease) return deny('not-controller');
  if (context.lease.connectionId !== context.currentConnectionId) return deny('not-controller');
  if (!context.payloadOk) return deny('payload-too-large');
  if (!leaseDeadlineHolds(context.lease, context.nowMs)) return deny('lease-expired');
  return allow;
}

/**
 * MAJOR-1 (§4.3.7): observe is `BASE + SHARED` — the exact opt-in/share check
 * with no grant and no lease. Every `term.open`, forwarded session operation,
 * relayed output byte and catalogue publication is authorized by this
 * predicate, never by trunk-admission gates or loss hooks alone.
 */
export function evaluateObserve(base: PredicateDecision, shared: PredicateDecision): PredicateDecision {
  if (!base.ok) return base;
  return shared;
}

/** Facts shared by `acquire-init` and `acquire-execute` (r4 §4.3.7). */
export interface AcquireInitFacts {
  /** The exact `(sid, generation, incarnation)` is opted in and operable. */
  readonly optedIn: PredicateDecision;
  /** Control dependencies (PostgreSQL, audit) are healthy. */
  readonly healthyControlDeps: boolean;
  /** Another connection holds a remote lease on that session. */
  readonly heldByOther: boolean;
  /**
   * The lease bound computable WITHOUT the grant (session, epoch cap and v1
   * deadlines only), `undefined` when even that bound is too short.
   */
  readonly possibleLeaseExpiresAtMs?: number;
}

/**
 * r4 M1 — `acquire-init`: `BASE` + `SHARED` + operable session + healthy
 * control dependencies + no conflicting holder + sufficient possible lease
 * duration. Explicitly NOT required: an existing grant, an existing controller
 * lease, or a completed proof — initiation creates the ceremony that will
 * produce them.
 */
export function evaluateAcquireInit(base: PredicateDecision, facts: AcquireInitFacts): PredicateDecision {
  if (!base.ok) return base;
  if (!facts.optedIn.ok) return facts.optedIn;
  if (!facts.healthyControlDeps) return deny('recovery-unavailable');
  if (facts.heldByOther) return deny('refused-held');
  if (facts.possibleLeaseExpiresAtMs === undefined) return deny('lease-too-short');
  return allow;
}

export interface AcquireExecuteFacts {
  /** A live `ConnectionControlGrant` on this exact browser connection. */
  readonly hasGrant: boolean;
  /** The per-lease deadline computed WITH the grant, `undefined` when too short. */
  readonly leaseExpiresAtMs?: number;
}

/**
 * r4 M1 — `acquire-execute`: `acquire-init` + a valid grant on this exact
 * connection + a computed valid per-lease deadline. Explicitly NOT required:
 * an existing controller lease.
 */
export function evaluateAcquireExecute(init: PredicateDecision, facts: AcquireExecuteFacts): PredicateDecision {
  if (!init.ok) return init;
  if (!facts.hasGrant) return deny('step-up-required');
  if (facts.leaseExpiresAtMs === undefined) return deny('lease-too-short');
  return allow;
}

/**
 * §4.3.7 release and emergency are **never refused**: no latch, timebox,
 * grant, audit or database condition applies. The caller keeps the lease
 * holder check for release (idempotent: releasing nothing answers `released`)
 * but nothing can fence it.
 */
export function evaluateRelease(): PredicateDecision {
  return allow;
}

export function evaluateEmergency(): PredicateDecision {
  return allow;
}

/** Facts for r4 `recover-init` — evaluated WITHOUT `BASE` (a latch is set by definition). */
export interface RecoverInitFacts {
  readonly nowMs: number;
  readonly sessionExpiresAtMs: number;
  readonly v1ExpiresAtMs?: number;
  /** OWNER: authenticated owner, tenant/mesh, valid session (checked by the caller). */
  readonly ownerOk: boolean;
  /** AUTHORITY: claimed generation confirmed, clock qualified, authority unexpired, barrier done. */
  readonly brokerGenerationConfirmed: boolean;
  readonly clockQualified?: boolean;
  readonly authorityExpiresAtMs?: number;
  readonly barrierComplete?: boolean;
  /** The targeted durable latch is set. */
  readonly targetedLatchSet: boolean;
  readonly databaseReachable: boolean;
  readonly auditHealthy: boolean;
  readonly pendingRestrictive: boolean;
  /** The pinned key is eligible (not revoked). */
  readonly keyEligible: boolean;
  readonly supersededOrDraining?: boolean;
}

/**
 * r4 M1 — `recover-init`: `OWNER` + `AUTHORITY` + v1 not expired + targeted
 * durable latch set + healthy PostgreSQL/audit + no pending restrictive
 * persistence + eligible pinned key. Deliberately NOT `BASE` (recovery operates
 * while a latch is set) and explicitly NOT required: an existing grant, an
 * existing lease, a completed recovery proof, or all other latches clear.
 */
export function evaluateRecoverInit(facts: RecoverInitFacts): PredicateDecision {
  if (!facts.ownerOk) return deny('step-up-required');
  if (facts.supersededOrDraining) return deny('broker-generation-unconfirmed');
  if (!facts.brokerGenerationConfirmed) return deny('broker-generation-unconfirmed');
  if (facts.clockQualified === false) return deny('clock-unqualified');
  if (facts.authorityExpiresAtMs !== undefined && facts.nowMs >= facts.authorityExpiresAtMs) {
    return deny('authority-expired');
  }
  if (facts.barrierComplete === false) return deny('barrier-pending');
  if (facts.v1ExpiresAtMs !== undefined && facts.nowMs >= facts.v1ExpiresAtMs) return deny('timebox-expired');
  if (facts.nowMs >= facts.sessionExpiresAtMs) return deny('session-expired');
  if (!facts.targetedLatchSet) return deny('recovery-unavailable');
  if (!facts.databaseReachable || !facts.auditHealthy || facts.pendingRestrictive) return deny('recovery-unavailable');
  if (!facts.keyEligible) return deny('public-key-revoked');
  return allow;
}

export interface RecoverExecuteFacts {
  /** The exact live challenge reservation (`checking`) on the owning connection. */
  readonly reservationLive: boolean;
  /** The matching proof was freshly consumed exactly once (durable JTI winner). */
  readonly proofConsumed: boolean;
  /** The recovery operation intent is durably committed. */
  readonly recoveryIntentCommitted: boolean;
  /** The generation-conditional CAS is armed on the captured identities. */
  readonly casArmed: boolean;
}

/**
 * r4 M1 — `recover-execute`: `recover-init` + exact live challenge reservation
 * + matching freshly consumed single-use proof + committed recovery intent +
 * generation-conditional CAS. Explicitly NOT required: an existing control
 * grant or controller lease — recovery never attaches one.
 */
export function evaluateRecoverExecute(init: PredicateDecision, facts: RecoverExecuteFacts): PredicateDecision {
  if (!init.ok) return init;
  if (!facts.reservationLive) return deny('step-up-pending');
  if (!facts.proofConsumed) return deny('step-up-required');
  if (!facts.recoveryIntentCommitted) return deny('audit-unavailable');
  if (!facts.casArmed) return deny('refused-state-changed');
  return allow;
}

/** `EPOCH_CAP_MS = 7 200 000` (2 h) and `LEASE_TX_MARGIN_MS = 2 000`. */
export const epochCapMs = 7_200_000;
export const leaseTransmissionMarginMs = 2_000;
/** `MIN_LEASE_MS = 5 000`: below that the acquire is refused `lease-too-short`. */
export const minLeaseMs = 5_000;

export interface LeaseDeadlineTerms {
  /** `session.expiresAt` — the browser session the grant belongs to. */
  readonly sessionExpiresAtMs: number;
  /** `grant.expiresAtMs` — the connection control grant. */
  readonly grantExpiresAtMs: number;
  /** `epochGrantedAtMs` — when this acquire is being authorized. */
  readonly epochGrantedAtMs: number;
  /** `v1ExpiresAtMs` — `REMOTE_V1_EXPIRES_AT`. */
  readonly v1ExpiresAtMs?: number;
}

/**
 * MONDAY.md r3 §4.3.2 — the per-lease deadline:
 * `min(session.expiresAt, grant.expiresAtMs, epochGrantedAtMs + EPOCH_CAP_MS,
 * v1ExpiresAtMs) − LEASE_TX_MARGIN_MS`.
 *
 * Because `session.expiresAt` is one of the terms, the end of the browser
 * session ends each workstation lease even if this broker hangs or the link is
 * blackholed. Returns `undefined` when less than `MIN_LEASE_MS` would remain,
 * which the acquire predicate turns into `lease-too-short`.
 */
export function computeLeaseExpiresAtMs(terms: LeaseDeadlineTerms): number | undefined {
  const cap = Math.min(
    terms.sessionExpiresAtMs,
    terms.grantExpiresAtMs,
    terms.epochGrantedAtMs + epochCapMs,
    terms.v1ExpiresAtMs ?? Number.POSITIVE_INFINITY,
  );
  const deadline = cap - leaseTransmissionMarginMs;
  if (!Number.isFinite(deadline) || deadline - terms.epochGrantedAtMs < minLeaseMs) return undefined;
  return deadline;
}

/** `true` while the forwarded lease deadline still holds. */
export function leaseDeadlineHolds(lease: LeaseState, nowMs: number): boolean {
  return nowMs < lease.leaseExpiresAtMs;
}

/** Injected clock used where a predicate needs one; keeps the module pure. */
export interface PredicateClock {
  now(): number;
}

export function systemPredicateClock(clock: BrokerClock): PredicateClock {
  return { now: () => clock.now() };
}
