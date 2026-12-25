import { readLastStop, type ConnLatch, type ConnState } from '../../broker/protocol.ts';

// r4 §2.4: the wire `conn.state` carries the latch array; the derived boolean set and the
// compatibility summary are UI-owned (M-STP-2), like the copy maps keyed by `Loss`.
export interface ControlLatchSet {
  readonly killed: boolean;
  readonly quarantined: boolean;
  readonly recoveryRequired: boolean;
}
export type ControlSummary = ConnState['control'];
/** The validated `conn.state` hint: the wire frame with the latch array parsed into the set. */
export type ConnStateHint = Omit<ConnState, 'latches'> & { readonly latches: ControlLatchSet };
export type { ConnLatch };

// r4 §2.4: `stateGeneration` is a decimal string (or null when unavailable) on the wire. The
// browser never converts it to a JS number (values above 2^53 would silently lose precision).
const DECIMAL_GENERATION = /^[0-9]{1,20}$/;

export function isDecimalStateGeneration(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL_GENERATION.test(value);
}

/**
 * Parses the frozen r4 latch array (§2.4 step 0) into the derived boolean set. Only the three
 * known latch names are accepted, each at most once; any other shape — including the pre-r4
 * boolean object — is dropped.
 */
export function readControlLatches(value: unknown): ControlLatchSet | null {
  if (!Array.isArray(value)) return null;
  let killed = false;
  let quarantined = false;
  let recoveryRequired = false;
  for (const entry of value) {
    if (entry === 'killed') {
      if (killed) return null;
      killed = true;
    } else if (entry === 'quarantined') {
      if (quarantined) return null;
      quarantined = true;
    } else if (entry === 'recovery-required') {
      if (recoveryRequired) return null;
      recoveryRequired = true;
    } else {
      return null;
    }
  }
  return { killed, quarantined, recoveryRequired };
}

// r4 §2.4 step 0: the scalar `control` is a compatibility summary only, with priority
// killed, quarantined, recovery-required, active. The latch set stays authoritative.
export function controlSummaryOf(latches: ControlLatchSet): ControlSummary {
  if (latches.killed) return 'killed';
  if (latches.quarantined) return 'quarantined';
  if (latches.recoveryRequired) return 'recovery-required';
  return 'active';
}

const CONTROL_SUMMARIES: ReadonlySet<string> = new Set(['active', 'killed', 'quarantined', 'recovery-required']);

/**
 * Validates a `conn.state` hint (§2.4 step 0, r4 contract). The hint is a display hint only —
 * zero trust — but its shape is still checked: the browser reads the complete independent latch
 * set, cross-checks the scalar `control` summary against it, and treats `recoveryAvailable` /
 * `brokerFencePending` as hints only.
 */
export function readConnStateHint(frame: {
  readonly t?: unknown;
  readonly mode?: unknown;
  readonly reason?: unknown;
  readonly lastStop?: unknown;
  readonly control?: unknown;
  readonly controlGrant?: unknown;
  readonly grantExpiresAtMs?: unknown;
  readonly latches?: unknown;
  readonly recoveryAvailable?: unknown;
  readonly brokerFencePending?: unknown;
  readonly persisted?: unknown;
  readonly stateGeneration?: unknown;
}): ConnStateHint | null {
  if (frame.t !== 'conn.state') return null;
  if (frame.mode !== 'full' && frame.mode !== 'restricted') return null;
  if (typeof frame.control !== 'string' || !CONTROL_SUMMARIES.has(frame.control)) return null;
  if (typeof frame.controlGrant !== 'boolean') return null;
  if (typeof frame.recoveryAvailable !== 'boolean') return null;
  if (typeof frame.brokerFencePending !== 'boolean') return null;
  if (typeof frame.persisted !== 'boolean') return null;
  const latches = readControlLatches(frame.latches);
  if (!latches) return null;
  // The scalar summary must agree with the latch set: it is compatibility, never authority.
  if (frame.control !== controlSummaryOf(latches)) return null;
  const grantExpiresAtMs = frame.grantExpiresAtMs;
  if (grantExpiresAtMs !== undefined &&
    (typeof grantExpiresAtMs !== 'number' || !Number.isSafeInteger(grantExpiresAtMs))) return null;
  // r4: `stateGeneration` is required but nullable — a missing field is not the wire.
  if (frame.stateGeneration !== null && !isDecimalStateGeneration(frame.stateGeneration)) return null;
  const lastStop = readLastStop(frame.lastStop);
  const reason = frame.reason;
  if (reason !== undefined && reason !== 'killed' && reason !== 'node-quarantined' && reason !== 'recovery-required' &&
      reason !== 'broker-generation-unconfirmed' && reason !== 'broker-superseded' &&
      reason !== 'broker-fence-pending' && reason !== 'audit-unavailable') return null;
  return {
    t: 'conn.state',
    ch: 0,
    mode: frame.mode,
    ...(reason && { reason }),
    ...(lastStop && { lastStop }),
    control: frame.control as ControlSummary,
    controlGrant: frame.controlGrant,
    latches,
    recoveryAvailable: frame.recoveryAvailable,
    brokerFencePending: frame.brokerFencePending,
    persisted: frame.persisted,
    stateGeneration: frame.stateGeneration,
    ...(grantExpiresAtMs === undefined ? {} : { grantExpiresAtMs }),
  };
}

/** A restrictive transition (kill, quarantine, revocation / recovery-required) is any set latch. */
export function hasRestrictiveLatch(latches: ControlLatchSet): boolean {
  return latches.killed || latches.quarantined || latches.recoveryRequired;
}

/** The site opens terminals and gives its list. */
export function serves(hint: ConnStateHint): boolean {
  return hint.mode === 'full' && !hasRestrictiveLatch(hint.latches);
}

/** The site holds everything for now, and comes back by itself: nobody has anything to do. */
export function resumes(hint: ConnStateHint): boolean {
  return hint.mode === 'restricted' && !hasRestrictiveLatch(hint.latches);
}

/**
 * Reads the frozen r4 recovery success body (§2.4: `200 { control, latches, stateGeneration }`).
 * The latch array uses the same wire shape as `conn.state`; `stateGeneration` is required but
 * nullable. An unparseable body is not a confirmed success.
 */
export function readRecoverySuccessBody(payload: unknown): {
  readonly control: ControlSummary;
  readonly latches: ControlLatchSet;
  readonly stateGeneration: string | null;
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.control !== 'string' || !CONTROL_SUMMARIES.has(record.control)) return null;
  const latches = readControlLatches(record.latches);
  if (!latches) return null;
  if (record.control !== controlSummaryOf(latches)) return null;
  if (record.stateGeneration !== null && !isDecimalStateGeneration(record.stateGeneration)) return null;
  return {
    control: record.control as ControlSummary,
    latches,
    stateGeneration: record.stateGeneration as string | null,
  };
}

export type RecoveryOp = 'reactivate' | 'resume-after-unclean' | 'unquarantine';

export const recoveryOps: ReadonlySet<string> = new Set<RecoveryOp>([
  'reactivate', 'resume-after-unclean', 'unquarantine',
]);

export function isRecoveryOp(value: unknown): value is RecoveryOp {
  return typeof value === 'string' && recoveryOps.has(value);
}

// The frozen recovery contract (§2.4): /reactivate and /quarantine/recover stay where they are.
export function recoveryExecutePath(op: RecoveryOp): string {
  return op === 'unquarantine' ? '/api/v1/quarantine/recover' : '/api/v1/reactivate';
}
