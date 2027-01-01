import { readLastStop, type ConnState } from '../../broker/protocol.ts';

/** What an act closed, and only a passkey opens again. Whatever else the site holds passes by itself, under any name. */
export interface ControlLatchSet {
  /** The owner stopped everything. */
  readonly killed: boolean;
  /** Two connections used the same key. */
  readonly quarantined: boolean;
}
/** What the page reads of `conn.state`. */
export type ConnStateHint = Omit<ConnState, 'control' | 'latches' | 'reason' | 'recoveryAvailable'> & {
  readonly latches: ControlLatchSet;
  readonly controlFromSiteSession?: boolean;
  /** The number of the stop that the site writes, or has written. */
  readonly orderId?: string;
};

// r4 §2.4: `stateGeneration` is a decimal string (or null when unavailable) on the wire. The
// browser never converts it to a JS number (values above 2^53 would silently lose precision).
const DECIMAL_GENERATION = /^[0-9]{1,20}$/;

export function isDecimalStateGeneration(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL_GENERATION.test(value);
}

const ORDER_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** The number of a stop, as the page and the site both take it. */
export function isOrderId(value: unknown): value is string {
  return typeof value === 'string' && ORDER_ID.test(value);
}

/**
 * Reads the latches of the wire (§2.4 step 0), with their summary `control`: a stop counts as soon as one of the two names
 * it. A name that this page does not know closes nothing here: `mode` alone says that the site holds.
 */
export function readControlLatches(value: unknown, control?: unknown): ControlLatchSet | null {
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string')) return null;
  const has = (name: string) => control === name || value.includes(name);
  return { killed: has('killed'), quarantined: has('quarantined') };
}

/**
 * Validates a `conn.state` hint (§2.4 step 0, r4 contract). It only chooses what the page shows — zero trust — but its
 * shape is still checked. What the page does not use is not read: a new name there never hides a stop.
 */
export function readConnStateHint(frame: {
  readonly t?: unknown;
  readonly mode?: unknown;
  readonly phone?: unknown;
  readonly lastStop?: unknown;
  readonly control?: unknown;
  readonly controlGrant?: unknown;
  readonly controlFromSiteSession?: unknown;
  readonly grantExpiresAtMs?: unknown;
  readonly latches?: unknown;
  readonly brokerFencePending?: unknown;
  readonly persisted?: unknown;
  readonly orderId?: unknown;
  readonly stateGeneration?: unknown;
}): ConnStateHint | null {
  if (frame.t !== 'conn.state') return null;
  if (frame.mode !== 'full' && frame.mode !== 'restricted') return null;
  if (typeof frame.controlGrant !== 'boolean') return null;
  if (typeof frame.brokerFencePending !== 'boolean') return null;
  if (typeof frame.persisted !== 'boolean') return null;
  const latches = readControlLatches(frame.latches, frame.control);
  if (!latches) return null;
  const grantExpiresAtMs = frame.grantExpiresAtMs;
  if (grantExpiresAtMs !== undefined &&
    (typeof grantExpiresAtMs !== 'number' || !Number.isSafeInteger(grantExpiresAtMs))) return null;
  // r4: `stateGeneration` is required but nullable — a missing field is not the wire.
  if (frame.stateGeneration !== null && !isDecimalStateGeneration(frame.stateGeneration)) return null;
  const lastStop = readLastStop(frame.lastStop);
  const { persisted, orderId } = frame;
  return {
    t: 'conn.state',
    ch: 0,
    mode: frame.mode,
    ...(frame.mode === 'full' && typeof frame.phone === 'string' && /^conn_[\w-]{21}[AQgw]$/.test(frame.phone) && { phone: frame.phone }),
    ...(lastStop && { lastStop }),
    ...(isOrderId(orderId) && { orderId }),
    controlGrant: frame.controlGrant,
    controlFromSiteSession: frame.controlFromSiteSession === true,
    // A stop has its number before it is written, and its latch only after.
    latches: isOrderId(orderId) && !persisted ? { ...latches, killed: true } : latches,
    brokerFencePending: frame.brokerFencePending,
    persisted,
    stateGeneration: frame.stateGeneration,
    ...(grantExpiresAtMs === undefined ? {} : { grantExpiresAtMs }),
  };
}

/** A person has to lift it. */
export function hasRestrictiveLatch(latches: ControlLatchSet): boolean {
  return latches.killed || latches.quarantined;
}

/**
 * What the page goes by while its own stop is not settled: everything is closed, whatever the site says. It can be another
 * server, which has not heard of that stop yet.
 */
export function stoppedHere(said?: ConnStateHint): ConnStateHint {
  return {
    t: 'conn.state', ch: 0, controlGrant: false, brokerFencePending: false, stateGeneration: null, ...said,
    mode: 'restricted', persisted: false, controlFromSiteSession: false,
    latches: { killed: true, quarantined: said?.latches.quarantined === true },
  };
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
 * Reads the success body of a lift (§2.4: `200 { control, latches, stateGeneration }`). The latches have the shape of
 * `conn.state`; `stateGeneration` is required but nullable. An unparseable body is not a confirmed success.
 */
export function readRecoverySuccessBody(payload: unknown): {
  readonly latches: ControlLatchSet;
  readonly stateGeneration: string | null;
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.control !== 'string') return null;
  const latches = readControlLatches(record.latches, record.control);
  if (!latches) return null;
  if (record.stateGeneration !== null && !isDecimalStateGeneration(record.stateGeneration)) return null;
  return { latches, stateGeneration: record.stateGeneration as string | null };
}

export type RecoveryOp = 'reactivate' | 'unquarantine';

export const recoveryOps: ReadonlySet<string> = new Set<RecoveryOp>(['reactivate', 'unquarantine']);

export function isRecoveryOp(value: unknown): value is RecoveryOp {
  return typeof value === 'string' && recoveryOps.has(value);
}

// The frozen recovery contract (§2.4): /reactivate and /quarantine/recover stay where they are.
export function recoveryExecutePath(op: RecoveryOp): string {
  return op === 'unquarantine' ? '/api/v1/quarantine/recover' : '/api/v1/reactivate';
}
