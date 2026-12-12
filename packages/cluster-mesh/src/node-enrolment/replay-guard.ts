// Signed-request replay protection port for the enrolment surface.
//
// A valid signature establishes authenticity, never single use. The port is
// small on purpose: the enrolment authority asks one question — may this
// nonce be admitted, and until when must it stay retained — and the answer
// carries the retention deadline the caller itself derived from the signed
// timestamp, so a future-dated request can never outlive its own entry.
//
// The default implementation is process-local and bounded. It refuses a
// same-process replay inside one acceptance window and nothing more: it is
// lost on restart and shared by no replica. Cluster-mesh's transverse
// `replay-guard` capability (durable, ledger-backed, mesh-wide) replaces this
// port at assembly time; no enrolment domain state is written by either.

/** A nonce to admit, with the instant it stops needing retention. */
export interface ReplayAdmission {
  /** Stable uniqueness namespace (protocol surface, not a request field). */
  readonly namespace: string;
  readonly nonce: string;
  /** Latest instant the signed request can still pass timestamp validation. */
  readonly acceptUntilMs: number;
  /** The caller's authoritative clock instant, in epoch milliseconds. */
  readonly nowMs: number;
}

/**
 * `accepted` admits the nonce once, `replay` refuses a nonce already admitted
 * inside its window, `expired` refuses an admission whose own window is over,
 * `invalid` refuses a malformed or unbounded admission and `unavailable`
 * refuses rather than evicting a live entry (never fail open).
 */
export type ReplayDecision =
  | 'accepted'
  | 'replay'
  | 'expired'
  | 'invalid'
  | 'unavailable';

export interface ReplayGuardPort {
  consume(admission: ReplayAdmission): ReplayDecision | Promise<ReplayDecision>;
}

/**
 * Longest retention any signed enrolment request may claim: the ±300 s
 * timestamp window plus the 5 s inter-pod skew (clause 12/23) plus a 5 s
 * qualification margin. An admission claiming more is refused as `invalid`
 * rather than trusted, so a caller cannot pin memory or hide a stale entry.
 */
export const REPLAY_MAX_HORIZON_MS = 610_000;

export const DEFAULT_REPLAY_GUARD_CAPACITY = 4096;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

/**
 * Bounded, process-local replay guard. Expired entries are dropped before any
 * capacity decision, a live entry is never evicted to make room, and an
 * exhausted guard answers `unavailable` so the caller refuses the request.
 */
export function createProcessLocalReplayGuard(options: {
  readonly capacity?: number;
  readonly maxHorizonMs?: number;
} = {}): ReplayGuardPort {
  const capacity = options.capacity ?? DEFAULT_REPLAY_GUARD_CAPACITY;
  const maxHorizonMs = options.maxHorizonMs ?? REPLAY_MAX_HORIZON_MS;
  if (!isPositiveInteger(capacity) || !isPositiveInteger(maxHorizonMs)) {
    throw new Error('replay-guard-invalid-options');
  }
  const retained = new Map<string, number>();
  const keyOf = (namespace: string, nonce: string): string => `${namespace}\u0000${nonce}`;
  return {
    consume(admission) {
      const { namespace, nonce, acceptUntilMs, nowMs } = admission;
      if (typeof namespace !== 'string' || namespace.length === 0
        || typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 256
        || !Number.isFinite(acceptUntilMs) || !Number.isFinite(nowMs)) {
        return 'invalid';
      }
      for (const [held, expiresAtMs] of retained) {
        if (expiresAtMs <= nowMs) {
          retained.delete(held);
        }
      }
      if (acceptUntilMs <= nowMs) {
        return 'expired';
      }
      if (acceptUntilMs - nowMs > maxHorizonMs) {
        return 'invalid';
      }
      const key = keyOf(namespace, nonce);
      if (retained.has(key)) {
        return 'replay';
      }
      if (retained.size >= capacity) {
        return 'unavailable';
      }
      retained.set(key, acceptUntilMs);
      return 'accepted';
    },
  };
}
