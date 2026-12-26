// WET-2.2 clause 27 evidence classes (pure core; the stateful engine —
// snapshot-bound step-up, proven-custody revocation, confirmation-time
// re-classification — lives here too and is composed by the authority).
// Zero scoring: outcome P (probeId-pong-proven simultaneous custody) is the
// only revoking class; every soft signal at most raises one snapshot-bound
// step-up-2fa. Hours, volume, reconnect counts and clientTime are never
// inputs.
import { isIP } from 'node:net';
import { clientFamilyOf, type ClientMetaTuple, type HabitProfile } from './types.js';

export type NetworkSignalsMode = 'unavailable' | 'trusted-proxy';

export interface CoarseNetwork {
  readonly asn: string;
  readonly country: string;
}

export interface VerifiedObservation {
  readonly source: 'handshake' | 'refresh';
  readonly clientMeta: ClientMetaTuple;
  readonly asn?: string;
  readonly country?: string;
  readonly linkGeneration?: number;
  readonly observedAt: string;
}

// A confirmed family stores only the first version component. Match an
// upgrade of that client without treating a different name as an update.
export function confirmedClient(profile: HabitProfile, meta: ClientMetaTuple) {
  const family = clientFamilyOf(meta);
  const host = profile.knownFingerprints.filter(entry =>
    entry.platform === meta.platform && entry.arch === meta.arch);
  const exact = host.find(entry => entry.clientFamily === family);
  if (exact) return exact;
  const version = /^(?:(.+)\/)?(\d+)$/;
  const current = version.exec(family);
  if (!current) return undefined;
  return host.find(entry => {
    const paired = version.exec(entry.clientFamily);
    return paired && paired[1] === current[1] && Number(paired[2]) < Number(current[2]);
  });
}

/**
 * Soft-signal set for one verified event, computed only from the event's
 * own signed/observed fields and membership in the confirmed habit sets.
 * Network fields are present only when a trusted-proxy resolution actually
 * produced a coarse pair for this event.
 */
export function classifySoftSignals(profile: HabitProfile, observation: VerifiedObservation): string[] {
  const signals: string[] = [];
  if (!confirmedClient(profile, observation.clientMeta)) {
    signals.push('client.meta_change');
  }
  if (observation.asn !== undefined && observation.country !== undefined) {
    const knownNetwork = profile.knownNetworks.some(
      (entry) => entry.asn === observation.asn && entry.country === observation.country,
    );
    if (!knownNetwork) {
      signals.push('net.new_network');
    }
  }
  return signals;
}

/**
 * Clause 17 active displacement probe, pong-only proof: proven custody
 * fires only when the displaced link answers a pong echoing the exact
 * fresh probeId AFTER the new socket opened. Every other displaced-link
 * behaviour (silent half-open socket, routine pong, stale/wrong probeId,
 * buffered frames) proves nothing.
 */
export function evaluateDisplacementProbe(input: {
  readonly probeId: string;
  readonly pongProbeId?: string | null;
  readonly pongAfterNewSocketOpened: boolean;
}): 'link.active_supersede' | null {
  if (!isProbeId(input.probeId) || input.pongProbeId !== input.probeId) {
    return null;
  }
  return input.pongAfterNewSocketOpened ? 'link.active_supersede' : null;
}

/** probeId is a fresh 128-bit value: exactly 22 base64url characters. */
export const PROBE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function isProbeId(value: unknown): value is string {
  return typeof value === 'string' && PROBE_ID_PATTERN.test(value);
}

// -- CIDR-only trusted client IP resolution (clause 27) ----------------------

export interface TrustedClientIpResult {
  readonly mode: NetworkSignalsMode;
  readonly ip?: string;
}

const ipv4ToBigInt = (ip: string): bigint => {
  const parts = ip.split('.');
  let value = 0n;
  for (const part of parts) {
    value = (value << 8n) | BigInt(Number(part));
  }
  return value;
};

const ipv6ToBigInt = (ip: string): bigint => {
  const normalize = (value: string): string => {
    let expanded = value;
    if (expanded.includes('::')) {
      const [head, tail] = expanded.split('::');
      const headParts = head ? head.split(':') : [];
      const tailParts = tail ? tail.split(':') : [];
      const missing = 8 - headParts.length - tailParts.length;
      expanded = [...headParts, ...Array.from({ length: missing }, () => '0'), ...tailParts].join(':');
    }
    return expanded;
  };
  let value = 0n;
  for (const group of normalize(ip).split(':')) {
    value = (value << 16n) | BigInt(Number.parseInt(group || '0', 16));
  }
  return value;
};

const ipToBigInt = (ip: string): { value: bigint; bits: number } | null => {
  const normalized = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  const family = isIP(normalized);
  if (family === 4) {
    return { value: ipv4ToBigInt(normalized), bits: 32 };
  }
  if (family === 6) {
    return { value: ipv6ToBigInt(normalized), bits: 128 };
  }
  return null;
};

/** True when `ip` falls inside CIDR `cidr` (v4 or v6, mapped-v4 tolerated). */
export function ipInCidr(ip: string, cidr: string): boolean {
  const slash = cidr.lastIndexOf('/');
  if (slash === -1) {
    return false;
  }
  const network = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  const ipValue = ipToBigInt(ip);
  const netValue = ipToBigInt(network);
  if (!ipValue || !netValue || ipValue.bits !== netValue.bits) {
    return false;
  }
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > ipValue.bits) {
    return false;
  }
  if (prefix === 0) {
    return true;
  }
  const shift = BigInt(ipValue.bits - prefix);
  return (ipValue.value >> shift) === (netValue.value >> shift);
}

/**
 * CIDR-only resolver with zero hop-count fallback: the peer is trusted
 * only when trustedProxyCidrs is non-empty and the peer IP is inside a
 * listed CIDR. The client address is the first untrusted entry seen
 * walking X-Forwarded-For from the right (the end appended by trusted
 * proxies); the left-hand prefix is client-controlled and never read.
 * A chain naming no untrusted client fails closed. With no header the
 * peer itself is the client (the PROXY-protocol case).
 */
export function resolveTrustedClientIp(
  peerIp: string,
  xffHeader: string | null,
  trustedProxyCidrs: readonly string[],
): TrustedClientIpResult {
  if (!peerIp || trustedProxyCidrs.length === 0) {
    return { mode: 'unavailable' };
  }
  if (!trustedProxyCidrs.some((cidr) => ipInCidr(peerIp, cidr))) {
    return { mode: 'unavailable' };
  }
  if (xffHeader) {
    const entries = xffHeader.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (isIP(entry) === 0) {
        return { mode: 'unavailable' };
      }
      if (trustedProxyCidrs.some((cidr) => ipInCidr(entry, cidr))) {
        continue;
      }
      return { mode: 'trusted-proxy', ip: entry };
    }
    return { mode: 'unavailable' };
  }
  if (isIP(peerIp) !== 0) {
    return { mode: 'trusted-proxy', ip: peerIp };
  }
  return { mode: 'unavailable' };
}

/**
 * Offline coarse lookup port. Returns only { asn, country }; a missing
 * snapshot or one older than 90 days must fail closed (see
 * resolveCoarseNetwork).
 */
export interface NetworkLookupPort {
  lookup(ip: string): CoarseNetwork | null;
  snapshotAgeDays(): number;
}

export const NETWORK_SNAPSHOT_MAX_AGE_DAYS = 90;

// -- clause 27 reader rules ----------------------------------------------------

export type AnomalyViewerRole = 'tenant-admin' | 'workspace-admin' | 'org-admin' | 'member';

export interface AnomalyViewer {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: AnomalyViewerRole;
}

export interface AnomalyRecordRef {
  readonly userId: string;
  readonly tenantId: string;
}

/** Detailed habit data (sets, snapshot, lastObserved): owning user only. */
export function canReadHabitDetail(record: AnomalyRecordRef, viewer: AnomalyViewer): boolean {
  return viewer.userId === record.userId;
}

/** Anomaly sink rows (no coarse location): owner and tenant administrator. */
export function canReadAnomalySink(record: AnomalyRecordRef, viewer: AnomalyViewer): boolean {
  if (viewer.userId === record.userId) {
    return true;
  }
  return viewer.role === 'tenant-admin' && viewer.tenantId === record.tenantId;
}

export function habitDetailForViewer(
  profile: HabitProfile,
  record: AnomalyRecordRef,
  viewer: AnomalyViewer,
): HabitProfile | null {
  return canReadHabitDetail(record, viewer) ? profile : null;
}

/** Workspace/organisation admins see anomaly action counts only. */
export function anomalyCountsView(events: readonly { readonly kind: string; readonly action?: string }[]): {
  readonly stepUpRequired: number;
  readonly stepUpCleared: number;
  readonly revoked: number;
} {
  let stepUpRequired = 0;
  let stepUpCleared = 0;
  let revoked = 0;
  for (const event of events) {
    if (event.kind === 'enrolment.anomaly.step_up_required' || event.action === 'step-up-2fa' && event.kind === 'enrolment.anomaly.step_up_required') {
      stepUpRequired += 1;
    } else if (event.kind === 'enrolment.anomaly.step_up_cleared') {
      stepUpCleared += 1;
    } else if (event.kind === 'enrolment.anomaly.revoked') {
      revoked += 1;
    }
  }
  return { stepUpRequired, stepUpCleared, revoked };
}

/**
 * Resolves the coarse network for one event. Fails closed to undefined
 * (net.* absent, no step-up) in unavailable mode, on an untrusted peer, and
 * on a missing or stale MMDB snapshot. The raw IP never escapes this call.
 */
export function resolveCoarseNetwork(input: {
  readonly mode: NetworkSignalsMode;
  readonly peerIp?: string;
  readonly xffHeader?: string | null;
  readonly trustedProxyCidrs?: readonly string[];
  readonly lookup?: NetworkLookupPort | null;
}): CoarseNetwork | undefined {
  if (input.mode !== 'trusted-proxy') {
    return undefined;
  }
  const resolved = resolveTrustedClientIp(
    input.peerIp ?? '',
    input.xffHeader ?? null,
    input.trustedProxyCidrs ?? [],
  );
  if (resolved.mode !== 'trusted-proxy' || !resolved.ip || !input.lookup) {
    return undefined;
  }
  if (input.lookup.snapshotAgeDays() > NETWORK_SNAPSHOT_MAX_AGE_DAYS) {
    return undefined;
  }
  return input.lookup.lookup(resolved.ip) ?? undefined;
}
