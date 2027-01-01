import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { encodeTrunkFrame, isSxRecord, isSxWatch, trunkRecordDirection, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import { isSessionFileRequest, isSessionFileResponse, isSessionOptionsQuery, isSessionOptionsState } from '#cluster-mesh/trunk';
import { isPhoneReply, PHONE_CALL_ID, PHONE_MAX_BYTES } from '#cluster-mesh/trunk';
import type { KeyObject } from 'node:crypto';
import { isRemoteDecision } from '../chat/decisions.ts';
import type { ApprovedKey } from './enrollment-store.ts';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrokerClock, BrokerSocket, PhoneResult, SummaryNotice, TrunkFrame, TrunkRecord } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type { CatalogueAttachment } from '../catalogue/read-model.ts';
import { remoteMounts } from '../ports/remote.ts';
import type { TrunkUpgradePort } from '../ports/remote.ts';
import {
  computeKeyFingerprint,
  InMemoryControlStateStore,
} from './control-state-store.ts';
import type { ControlStateStore } from './control-state-store.ts';
import { CATALOGUE_RECORD_MAX_BYTES, FrameDecoder, LinkSequence, TRUNK_RECORD_MAX_BYTES, canonicalBytes, encodeRecord } from './jcs-wire.ts';

/**
 * Enrollment-backed `/trunk/v1` admission aligned with `SPEC §7.2`
 * and `h2a` `trunk-client.ts`:
 * - Ed25519 signature verified first over canonical JCS `TrunkAuthPayload`.
 * - Single-use 256-bit nonce with mandatory 60 s pre-auth timeout (Clause 23).
 * - Full `ready` / `state.begin` / `state.end` (SHA-256) / `state.active` sync.
 * - Channel-0 `ping`/`pong` heartbeats (15 s / 45 s) and `x-*` liveness.
 * - S2 active timebox expiry (`enrol.lifecycle { kind: 'hard-expired' }`).
 * - S3 ordered `kill` -> `bye` (1.5 s cap) and durable reconnect rejection.
 * - S6 duplicate workstation key quarantine with 2 s `ping { probeId }` check.
 */
/** r4 §4.3.9 authority window handed to the trunk after each confirmed heartbeat. */
export interface TrunkAuthority {
  readonly brokerGeneration: number;
  readonly bootId: string;
  readonly stateGeneration: number;
  readonly trunkId: string;
  /** Absolute epoch-ms end of the request-anchored generation-authority window. */
  readonly authorityExpiresAtMs: number;
}

export interface TrunkConfig {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly lookup: (nodeId: string, ref: string) => ApprovedKey | undefined | Promise<ApprovedKey | undefined>;
  readonly publicKey: KeyObject;
  /** Mandatory 14-day ceiling: past it every handshake, active trunk, and op fails closed. */
  readonly v1ExpiresAtMs: number;
  readonly clock?: BrokerClock;
  readonly audit: BrokerAudit;
  readonly controlState?: ControlStateStore;
  /** §4.3.9 pre-`ready` gate, last check: the broker generation is confirmed. */
  readonly clockQualified?: () => boolean;
  readonly generationConfirmed?: () => boolean;
  readonly brokerIdentity?: () => { brokerGeneration: number; bootId: string } | undefined;
  /** r4 §4.3.9: `false` until the predecessor barrier completed — no `ready` before it. */
  readonly barrierComplete?: () => boolean;
  /** r4 §4.3.9: the current authority window, extended into `ready` and `authority.renew`. */
  readonly authority?: () => TrunkAuthority | undefined;
  /** r4 M4: synchronous local fence hook (advance fence, invalidate grants/ceremonies, release leases). */
  readonly onFenceLocal?: (reason: string) => void;
  /** §4.3.9: called once when the broker generation can no longer be confirmed. */
  readonly onGenerationLost?: (reason: 'superseded' | 'unconfirmed') => void;
  /**
   * Offer `linkQuery: 1` in the hello. A workstation may then ask, with a signed
   * `link.query`, whether its previous link is closed before it authenticates.
   * Off by default: the hello and the handshake stay those of the legacy site.
   */
  readonly linkQuery?: boolean;
}

export interface TrunkServer {
  onAdmitted(
    attachment: CatalogueAttachment, socket: BrokerSocket<TrunkFrame>, mayOperate: () => boolean,
  ): TrunkConnection | undefined;
}

export interface TrunkConnection {
  receive(record: TrunkRecord, encodedCatalogueBytes?: number): void;
  disconnect(): void;
  /**
   * RESULTS #15: a ping is still without a pong `QUIET_AFTER_MS` after it left (`true`), then a
   * pong came (`false`). The link itself stays until its pong timeout.
   */
  quiet?(quiet: boolean): void;
}

export interface TrunkTransport {
  readonly attachment?: CatalogueAttachment;
  readonly socket: BrokerSocket<TrunkFrame>;
  /** r4 §4.3.9: the fresh per-trunk identity carried by `ready` and `authority.renew`. */
  readonly trunkId: string;
}

/** The transport handed over by the HTTP upgrade router; the adapter owns it. */
export interface UpgradeSocket {
  write(bytes: Uint8Array): boolean;
  flush(): Promise<void>;
  close(code?: number): void;
  onMessage(listener: (chunk: Uint8Array) => void): void;
  onClose(listener: () => void): void;
}

export interface TrunkAdapter extends TrunkUpgradePort<TrunkServer> {
  readonly keyFingerprint: string;
  dial(request: Request, transport: UpgradeSocket): TrunkTransport | undefined;
  /**
   * Stop the site silently. Only key removal sends kill and waits up to
   * 1.5 s for a matching bye on each authenticated link. A heartbeat can
   * deliver an already committed decision locally with persist: false.
   */
  killAll(options?: {
    readonly orderId?: string; readonly reason?: string; readonly revokeKey?: boolean; readonly persist?: boolean;
  }): Promise<{ ackedByWorkstation: boolean }>;
  /**
   * MAJOR-3 (§4.3.3): the per-link acknowledgement state of the in-flight
   * kill. The HTTP kill route reads this at its 1.9 s deadline so the answer
   * reports `workstationAcked` from what actually settled inside the window,
   * instead of substituting `false` whenever slow persistence outlives a
   * fast workstation `bye`.
   */
  killAckSnapshot(orderId?: string): { ackedByWorkstation: boolean };
  /** §4.3.9: closes every `/trunk/v1` link, e.g. on an unconfirmed generation. */
  closeTrunk(reason: string): void;
  /**
   * The single hard-expiry close path: `enrol.lifecycle { kind:
   * 'hard-expired' }` notice, then close 1008, on every live/probing link.
   * Idempotent — later calls (timer, sweep, authority watchdog) are no-ops.
   */
  enforceHardExpiry(): void;
  /** §4.3.2 wall-clock second line: enforces hard expiry once `clock.now()` reaches it. */
  sweep(): void;
  /**
   * r4 §4.3.9: sends `authority.renew` on every live link after a successful
   * generation confirmation. Only a strictly newer valid deadline on the same
   * generation/boot/state identity is sent; never beyond the v1 expiry.
   * Returns the number of links renewed.
   */
  renewAuthority(authority: TrunkAuthority): number;
  activeLinkCount(): number;
  close(): void;
}

const PRE_AUTH_LIMIT = 64;
const NONCE_TTL_MS = 60_000;
const APPLIED_DEADLINE_MS = 15_000;
const PING_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;
/**
 * A pong comes back in one round trip. Without one this long after its ping, the workstation is
 * told away to its pages, 10 to 25 s after a silent cut instead of 35 to 45 s. A pause of 5 s,
 * which a link often survives, is never told.
 */
const QUIET_AFTER_MS = 10_000;
const CUSTODY_PROBE_MS = 2_000;
const KILL_BYE_WAIT_MS = 1_500;
const REFUSAL_SAMPLE_LIMIT = 5;
const REFUSAL_WINDOW_MS = 10 * 60_000;
const WS_POLICY_VIOLATION = 1008;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function formatWet2Fingerprint(rawPublicKey: Uint8Array): string {
  const first10 = createHash('sha256').update(rawPublicKey).digest().subarray(0, 10);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of first10) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

function parseRawEd25519PublicKey(b64: unknown): { readonly raw: Buffer; readonly key: KeyObject } | undefined {
  if (typeof b64 !== 'string' || b64.length === 0) return undefined;
  const raw = Buffer.from(b64, 'base64');
  if (raw.byteLength !== 32 || raw.toString('base64') !== b64) return undefined;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: 'der',
      type: 'spki',
    });
    return { raw, key };
  } catch {
    return undefined;
  }
}

/** Admission is link-wide, so one predicate fences every acquire and input on the link. */
export function mayOperateBefore(
  clock: BrokerClock,
  v1ExpiresAtMs: number,
  controlState?: ControlStateStore,
  keyFingerprint?: string,
): () => boolean {
  return () => {
    if (clock.now() >= v1ExpiresAtMs) return false;
    if (controlState) {
      if (!controlState.isOperational()) return false;
      if (keyFingerprint && controlState.isKeyRevoked(keyFingerprint)) return false;
    }
    return true;
  };
}

function isTrunkUpgrade(request: Request): boolean {
  const headers = request.headers;
  // A browser never reaches the trunk mount, and a trunk never carries a cookie.
  if (headers.has('origin') || headers.has('cookie')) return false;
  const tokens = (headers.get('connection') ?? '').toLowerCase().split(',').map((token) => token.trim());
  return request.method === 'GET' && tokens.includes('upgrade') &&
    (headers.get('upgrade') ?? '').toLowerCase() === 'websocket' && Boolean(headers.get('sec-websocket-key'));
}

function decodeSignature(supplied: unknown): Buffer | undefined {
  if (typeof supplied !== 'string' || supplied.length !== 88) return undefined;
  const bytes = Buffer.from(supplied, 'base64');
  return bytes.length === 64 ? bytes : undefined;
}

function isPositiveIntArray(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every((entry) => typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 1);
}

interface IssuedChallenge {
  readonly nonce: string;
  readonly issuedAt: number;
  readonly serverTime: number;
}

/**
 * Rebuilds the canonical `TrunkAuthPayload` matching `h2a` `trunk-client.ts:872-882`.
 * Every server-issued field comes from the server's challenge, never the client echo.
 */
function buildSignedAuthPayload(
  config: TrunkConfig,
  issued: IssuedChallenge,
  record: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (typeof record.nodeId !== 'string' || !record.nodeId || record.nodeId.length > 128 ||
      typeof record.enrolmentRef !== 'string' || !record.enrolmentRef || record.enrolmentRef.length > 128) return undefined;
  // Reject any tampered echoed challenge field if present.
  const expectedEchoes: Readonly<Record<string, unknown>> = {
    nonce: issued.nonce,
    meshId: config.meshId,
    endpoint: config.endpoint,
    tenantId: config.tenantId,
    serverTime: issued.serverTime,
  };
  for (const [field, expected] of Object.entries(expectedEchoes)) {
    if (record[field] !== undefined && record[field] !== expected) return undefined;
  }
  // r4 §4.3.9: a legacy workstation that does not negotiate the r4 protocol
  // revision (2) lacks mandatory authority support (`authority.renew`) and is
  // refused; version 1 alone is not accepted any more.
  if (!isPositiveIntArray(record.protocolVersions) || !record.protocolVersions.includes(2)) {
    return undefined;
  }
  if (typeof record.clientTime !== 'number' || !Number.isFinite(record.clientTime)) {
    return undefined;
  }
  const payload: Record<string, unknown> = {
    nonce: issued.nonce,
    meshId: config.meshId,
    endpoint: config.endpoint,
    tenantId: config.tenantId,
    serverTime: issued.serverTime,
    nodeId: record.nodeId,
    enrolmentRef: record.enrolmentRef,
    protocolVersions: [...record.protocolVersions],
    clientTime: record.clientTime,
  };
  if (record.clientMeta !== undefined) {
    if (record.clientMeta === null || typeof record.clientMeta !== 'object' || Array.isArray(record.clientMeta)) {
      return undefined;
    }
    payload.clientMeta = record.clientMeta;
  }
  return payload;
}

interface Link {
  readonly transport: UpgradeSocket;
  readonly channel: BrokerSocket<TrunkFrame>;
  /** Per-direction link sequences (Spec §7.1): inbound from node, outbound from app. */
  readonly inbound: LinkSequence;
  readonly outbound: LinkSequence;
  challenge?: IssuedChallenge;
  /** The `link.query` asked on this hello: still being checked, then answered. */
  query?: 'pending' | 'answered';
  attachment?: CatalogueAttachment;
  fingerprint?: string;
  approval?: ApprovedKey;
  checking?: boolean;
  expectedImageSha256?: string;
  bindNonce?: string;
  cancelApproval?: () => void;
  cancelPreAuth?: () => void;
  cancelPing?: () => void;
  cancelPong?: () => void;
  cancelQuiet?: () => void;
  cancelProbe?: () => void;
  pendingProbeId?: string;
  awaitingKillBye?: () => void;
  /** The `killId` of the in-flight kill this link must acknowledge. */
  pendingKillId?: string;
  /** Set only by a matching `bye { reason: 'killed', killId }` during killAll. */
  killAcked?: boolean;
  /** r4 §4.3.9: fresh per-trunk identity, carried by `ready` and `authority.renew`. */
  trunkId?: string;
  /** r4 §4.3.9: the last authority deadline renewed on this link. */
  authorityExpiresAtMs?: number;
  /**
   * Row 18: the `stateGeneration` this link was admitted with. It is fixed for
   * the life of the link, so a drift closes the link instead of renewing it.
   */
  stateGeneration?: string;
  /** r4 M4: no authority renewal while the link is being probed after a duplicate. */
  authoritySuppressed?: boolean;
  lastPongAt: number;
  /** The times of the heartbeat pings still without a pong, oldest first. A pong answers one of them. */
  pings?: number[];
  /** The broker was told that a ping of this link has no answer. */
  quiet?: boolean;
  connection?: TrunkConnection;
  live: boolean;
  probing: boolean;
  suppressChannelClose: boolean;
  closed: boolean;
}

export function createTrunkAdapter(config: TrunkConfig): TrunkAdapter {
  const clock = config.clock ?? systemClock;
  const { audit } = config;
  const keyFingerprint = computeKeyFingerprint(config.publicKey);
  const controlState: ControlStateStore = config.controlState ?? new InMemoryControlStateStore({ now: () => clock.now() });
  // m1-r2: latched by enforceHardExpiry() (which can fire inside the UTC
  // bound window, before v1ExpiresAtMs). Once latched, no new link is
  // admitted and no admitted link may operate — ever, on this adapter.
  let hardExpired = false;
  const preAuth = new Set<Link>();
  const live = new Set<Link>();
  const probing = new Set<Link>();
  /** Every dialled link not yet shut down, whatever its phase: only these can hold a key. */
  const open = new Set<Link>();
  // A second page may request revocation after the first detached the links.
  const stoppedKeys = new Set<string>();
  let activeOrderId: string | undefined;
  /** MAJOR-3: links targeted by the in-flight `killAll`, visible to the deadline answer. */
  let activeKillLinks: Link[] | undefined;
  let server: TrunkServer | undefined;
  let linkGeneration = 0;
  let refusalWindow = { openedAt: 0, count: 0 };
  let cancelTimeboxTimer: (() => void) | undefined;

  function armTimeboxTimer(): void {
    cancelTimeboxTimer?.();
    cancelTimeboxTimer = undefined;
    const remaining = config.v1ExpiresAtMs - clock.now();
    if (remaining === Infinity) return;
    if (remaining <= 0) {
      enforceHardExpiry();
      return;
    }
    cancelTimeboxTimer = clock.schedule(remaining, () => {
      cancelTimeboxTimer = undefined;
      if (clock.now() >= config.v1ExpiresAtMs) {
        enforceHardExpiry();
      } else {
        armTimeboxTimer();
      }
    });
  }

  function enforceHardExpiry(): void {
    // A site without an end has no hard expiry to announce.
    if (hardExpired || config.v1ExpiresAtMs === Infinity || config.clockQualified?.() === false) return;
    hardExpired = true;
    cancelTimeboxTimer?.();
    cancelTimeboxTimer = undefined;
    if (live.size === 0 && preAuth.size === 0 && probing.size === 0) return;
    audit.record('timebox-expired');
    const hardExpiresAt = new Date(config.v1ExpiresAtMs).toISOString();
    for (const link of [...live, ...probing]) {
      emit(link, { t: 'enrol.lifecycle', ch: 0, kind: 'hard-expired', hardExpiresAt });
      shutdown(link, 'draining', WS_POLICY_VIOLATION);
    }
    for (const link of [...preAuth]) {
      emit(link, { t: 'err', ch: 0, code: 'v1-timebox-expired', retryable: false });
      shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
    }
  }

  armTimeboxTimer();

  /** At most five refusal receipts per ten-minute window, however hard the flood. */
  function sampleRefusal(): boolean {
    const now = clock.now();
    if (now - refusalWindow.openedAt >= REFUSAL_WINDOW_MS) refusalWindow = { openedAt: now, count: 0 };
    if (refusalWindow.count >= REFUSAL_SAMPLE_LIMIT) return false;
    refusalWindow.count += 1;
    return true;
  }

  function structured(type: unknown): type is string {
    return typeof type === 'string' && (type.startsWith('sx.') || type === 'x-sx-watch');
  }

  // Consume the sequence even for an ignored extension. Only remember the
  // length of a canonical summary, with a depth bound before recursive encoding.
  const summaries = new WeakMap<object, number>();
  function bounded(value: unknown, depth = 8): boolean {
    if (typeof value === 'number') return Number.isFinite(value);
    if (!value || typeof value !== 'object') return true;
    return depth > 0 && Object.values(value).every(item => bounded(item, depth - 1));
  }

  // Check before x-* extension handling, casts and recursive canonicalization.
  function acceptInbound(frame: Record<string, unknown>, bytes: Buffer): boolean {
    if (frame.t === 'x-phone-result') {
      if (frame.ch === 0 && frame.v === 1 && Number.isSafeInteger(frame.s) && Object.keys(frame).length === 6 && typeof frame.q === 'string' && PHONE_CALL_ID.test(frame.q) && bytes.length <= PHONE_MAX_BYTES && isPhoneReply(frame.body) && bytes.equals(canonicalBytes(frame))) summaries.set(frame, bytes.length);
      return true;
    }
    if (frame.t === 'x-sx-summary') {
      if (frame.ch === 0 && bytes.length <= CATALOGUE_RECORD_MAX_BYTES && bounded(frame) &&
          bytes.equals(canonicalBytes(frame))) summaries.set(frame, bytes.length);
      return true;
    }
    if (frame.t === 'term.gap') return frame.filled === undefined || typeof frame.filled === 'boolean';
    if (frame.t === 'x-sx-options' || frame.t === 'x-sx-file') {
      return bytes.length <= CATALOGUE_RECORD_MAX_BYTES &&
        (isSessionOptionsState(frame) || isSessionFileResponse(frame)) && bytes.equals(trunkRecordJcsBytes(frame));
    }
    if (!structured(frame.t)) return true;
    return trunkRecordDirection(frame.t) === 'node-to-app' && isSxRecord(frame) &&
      bytes.equals(trunkRecordJcsBytes(frame));
  }

  function emit(link: Link, record: Record<string, unknown>): boolean {
    if (link.closed || (record.t === 'x-phone' && (!link.live || link.probing || link.awaitingKillBye))) return false;
    if (record.t === 'x-sx-options' || record.t === 'x-sx-file') {
      const frame = { ...record, v: 1, s: link.outbound.last + 1 };
      if (!link.live || !(isSessionOptionsQuery(frame) || isSessionFileRequest(frame))) return false;
      const bytes = encodeTrunkFrame(frame);
      link.outbound.reserve();
      return link.transport.write(bytes);
    }
    if (structured(record.t)) {
      if (record.t === 'sx.permission' && !isRemoteDecision(record.decision)) return false;
      const frame = { ...record, v: 1, s: link.outbound.last + 1 };
      if (!link.live || trunkRecordDirection(record.t) !== 'app-to-node' ||
          !(isSxWatch(frame) || isSxRecord(frame))) return false;
      // Check escaped UTF-8 bytes with the actual next sequence before committing it.
      const bytes = encodeTrunkFrame(frame);
      link.outbound.reserve();
      return link.transport.write(bytes);
    }
    return link.transport.write(
      encodeRecord({ ...record, v: 1, s: link.outbound.reserve() }, TRUNK_RECORD_MAX_BYTES),
    );
  }

  function translateInbound(record: Record<string, unknown>): Record<string, unknown> {
    const t = record.t;
    if (t === 'term.opened') {
      const holderKind = record.holderKind === 'human' ? 'local' : record.holderKind;
      const gap = typeof record.gap === 'boolean' ? record.gap : Boolean(record.gap);
      return {
        ...record,
        holderKind,
        gap,
        modePrefix: typeof record.modePrefix === 'string' ? record.modePrefix : '',
        controllerEpoch: typeof record.controllerEpoch === 'number' ? record.controllerEpoch : 0,
      };
    }
    if (t === 'term.out') {
      return {
        ...record,
        seg: typeof record.seg === 'number' ? record.seg : 0,
        segLast: typeof record.segLast === 'boolean' ? record.segLast : true,
      };
    }
    return record;
  }

  function clearLinkTimers(link: Link): void {
    link.cancelApproval?.();
    link.cancelApproval = undefined;
    link.cancelPreAuth?.();
    link.cancelPreAuth = undefined;
    link.cancelPing?.();
    link.cancelPing = undefined;
    link.cancelPong?.();
    link.cancelPong = undefined;
    link.cancelQuiet?.();
    link.cancelQuiet = undefined;
    link.cancelProbe?.();
    link.cancelProbe = undefined;
  }

  function shutdown(link: Link, reason: 'disconnected' | 'protocol-error' | 'draining', closeCode = 1000): void {
    if (link.closed) return;
    link.closed = true;
    open.delete(link);
    if (link.trunkId) void controlState.forgetLink?.(link.trunkId);
    preAuth.delete(link);
    live.delete(link);
    probing.delete(link);
    clearLinkTimers(link);
    const killDone = link.awaitingKillBye;
    link.awaitingKillBye = undefined;
    const connection = link.connection;
    link.connection = undefined;
    link.channel.close(reason);
    link.transport.close(closeCode);
    connection?.disconnect();
    killDone?.();
  }

  function refuse(
    link: Link,
    event: 'auth-refused' | 'timebox-expired' | 'protocol-error',
    code: string,
  ): void {
    if (event !== 'auth-refused' || sampleRefusal()) audit.record(event);
    const retryable = code === 'broker-generation-unconfirmed' || code === 'sync-timeout';
    emit(link, { t: 'err', ch: 0, code, retryable });
    shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
  }

  function scheduleHeartbeat(link: Link): void {
    link.lastPongAt = clock.now();
    const armPing = () => {
      link.cancelPing = clock.schedule(PING_INTERVAL_MS, () => {
        link.cancelPing = undefined;
        if (link.closed || !link.live) return;
        const pingAt = clock.now();
        // At most three are without answer before the pong timeout: the bound only guards it.
        link.pings = [...(link.pings ?? []), pingAt].slice(-4);
        emit(link, { t: 'ping', ch: 0, at: pingAt });
        if (link.closed) return;
        // A question without an answer is said at once, not at the end of the pong timeout.
        link.cancelQuiet?.();
        link.cancelQuiet = clock.schedule(QUIET_AFTER_MS, () => {
          link.cancelQuiet = undefined;
          if (link.closed || !link.live || link.quiet || !link.pings?.includes(pingAt)) return;
          link.quiet = true;
          link.connection?.quiet?.(true);
        });
        armPing();
      });
    };
    const armPong = () => {
      link.cancelPong?.();
      const elapsed = Math.max(0, clock.now() - link.lastPongAt);
      const remaining = Math.max(0, PONG_TIMEOUT_MS - elapsed);
      link.cancelPong = clock.schedule(remaining, () => {
        link.cancelPong = undefined;
        if (link.closed || !link.live) return;
        shutdown(link, 'disconnected', 1000);
      });
    };
    armPing();
    armPong();
  }

  function reschedulePongTimeout(link: Link): void {
    link.lastPongAt = clock.now();
    link.cancelPong?.();
    link.cancelPong = clock.schedule(PONG_TIMEOUT_MS, () => {
      link.cancelPong = undefined;
      if (link.closed || !link.live) return;
      shutdown(link, 'disconnected', 1000);
    });
  }

  function refuseStopped(link: Link) {
    emit(link, controlState.isKeyRevoked(keyFingerprint)
      ? { t: 'err', ch: 0, code: 'public-key-revoked', retryable: false }
      : { t: 'err', ch: 0, code: 'handshake_busy', retryable: true, retryAfterMs: 5_000 });
  }

  // A question passes the same gates with the key it proved, without holding it.
  function rejectIfControlFenced(link: Link, fingerprint = link.fingerprint): boolean {
    if (fingerprint && controlState.isKeyRevoked(fingerprint)) {
      emit(link, { t: 'err', ch: 0, code: 'public-key-revoked', retryable: false });
      shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
      return true;
    }
    const snap = controlState.snapshot();
    // A removed workstation cannot retry its revoked pairing. A site-only
    // stop must keep the worker alive, even before it sends its identity.
    if (snap.killed) {
      refuseStopped(link);
      shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
      return true;
    }
    if (snap.quarantined) {
      emit(link, { t: 'err', ch: 0, code: 'node-quarantined', retryable: false });
      shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
      return true;
    }
    // §7 item 5, last pre-`ready` check: generation confirmed (§4.3.9).
    if (config.generationConfirmed !== undefined && !config.generationConfirmed()) {
      emit(link, { t: 'err', ch: 0, code: 'broker-generation-unconfirmed', retryable: true });
      shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
      return true;
    }
    // r4 §4.3.9: no `ready` before the predecessor barrier completed and the
    // watermark committed — not even for a clean predecessor.
    if (config.barrierComplete !== undefined && !config.barrierComplete()) {
      emit(link, { t: 'err', ch: 0, code: 'broker-fence-pending', retryable: true });
      shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
      return true;
    }
    return false;
  }

  /**
   * r4 M4 — fence BEFORE probe. After a second link `L2` authenticates with the
   * same key while `L1` is open, and synchronously before the first `await`:
   * set the local quarantine latch (starting durable persistence, independently
   * of the probe), stop native authority renewal, detach every prior link from
   * the broker and emit the diagnostic probe — then advance the authorization
   * fence through the broker-side hook, still in the same synchronous turn, so
   * its trunk close cannot shut the socket before the probe ping. The probe
   * cannot delay fencing or renew authority, and ZERO mutation forwarding is
   * permitted throughout the probe.
   */
  function quarantineDuplicate(newcomer: Link): void {
    const existingLinks = [...live].filter(prior => prior.fingerprint === newcomer.fingerprint);
    // 1. Synchronous local fence, before any await: latch first, then stop
    //    authority renewal on both links. The broker-side fence hook runs
    //    last in step 3 — still in this synchronous turn, but only after
    //    every prior link is detached, so its trunk close cannot pre-empt
    //    the probe (the killAll ordering, applied here too).
    void controlState.restrict('quarantined', {
      reason: 'duplicate-connection',
      overlapObserved: false,
    });
    // m2-r2: the broker-side fence runs from a finally — a custom transport
    // throwing synchronously on the newcomer err or the prior probe ping
    // must not bypass it (the latch above is already set either way).
    try {
      for (const link of [newcomer, ...existingLinks]) {
        link.authoritySuppressed = true;
      }
      // 2. Close L2 without `ready`; begin durable quarantine persistence
      //    immediately, independently of the probe.
      // fix4: a throwing newcomer emit must not skip the prior-link probe
      // below or strand the newcomer open — capture the failure, always
      // shut the newcomer down, serve every prior link, then rethrow.
      let newcomerFailure: unknown;
      let newcomerFailed = false;
      try {
        emit(newcomer, { t: 'err', ch: 0, code: 'node-quarantined', retryable: false });
      } catch (e) {
        newcomerFailed = true;
        newcomerFailure = e;
      }
      try {
        shutdown(newcomer, 'protocol-error', WS_POLICY_VIOLATION);
      } catch (e) {
        if (!newcomerFailed) {
          newcomerFailed = true;
          newcomerFailure = e;
        }
      }

      for (const prior of existingLinks) {
        live.delete(prior);
        prior.live = false;
        prior.probing = true;
        probing.add(prior);
        prior.cancelPing?.();
        prior.cancelPing = undefined;
        prior.cancelPong?.();
        prior.cancelPong = undefined;
        // Detach broker immediately so all leases release and zero terminal traffic passes,
        // without letting broker.#dropLink close the underlying WS before the 2 s probe runs.
        prior.suppressChannelClose = true;
        const conn = prior.connection;
        prior.connection = undefined;
        conn?.disconnect();

        // 3. The diagnostic-only probe. It never renews authority.
        const probeId = randomBytes(16).toString('base64url');
        prior.pendingProbeId = probeId;
        emit(prior, { t: 'ping', ch: 0, at: clock.now(), probeId });
        prior.cancelProbe = clock.schedule(CUSTODY_PROBE_MS, () => {
          prior.cancelProbe = undefined;
          prior.pendingProbeId = undefined;
          if (prior.closed) return;
          // No pong within 2 s: overlapping connections observed, prior link not
          // responsive. The key is NOT burned (§4.3.6); recovery still needs 2FA.
          audit.record('duplicate-key-quarantined', 1, { priorLinkResponsive: false });
          shutdown(prior, 'protocol-error', WS_POLICY_VIOLATION);
        });
      }
      if (newcomerFailed) throw newcomerFailure;
    } finally {
      // Broker-side fence (grants, ceremonies, leases, conn.state): every
      // prior link now holds `suppressChannelClose` and the probe ping, so
      // the fence's broker trunk close cannot shut the WS before the probe.
      config.onFenceLocal?.('duplicate-connection');
    }
  }

  function handleChannel0(link: Link, record: Record<string, unknown>): boolean {
    if (record.ch !== 0) return false;
    const t = record.t;
    if (typeof t === 'string' && t.startsWith('x-')) {
      // SPEC §7.2 / h2a idle `x-liveness` extension record on ch:0.
      return true;
    }
    if (t === 'ping') {
      if (typeof record.at !== 'number' || !Number.isFinite(record.at)) {
        refuse(link, 'protocol-error', 'invalid-record');
        return true;
      }
      if (!link.probing) {
        emit(link, {
          t: 'pong',
          ch: 0,
          at: record.at,
          ...(typeof record.probeId === 'string' ? { probeId: record.probeId } : {}),
        });
      }
      return true;
    }
    if (t === 'pong') {
      if (typeof record.at !== 'number' || !Number.isFinite(record.at)) {
        refuse(link, 'protocol-error', 'invalid-record');
        return true;
      }
      if (link.probing && link.pendingProbeId !== undefined) {
        if (record.probeId === link.pendingProbeId) {
          link.pendingProbeId = undefined;
          link.cancelProbe?.();
          link.cancelProbe = undefined;
          // §4.3.6: a responsive prior link proves OVERLAPPING connections, not
          // key custody. The burn stays as a conservative availability choice:
          // priorLinkResponsive === true adds the keyId to
          // revoked_node_fingerprints, and no operation ever removes it.
          void controlState.restrict('quarantined', {
            reason: 'duplicate-overlap',
            overlapObserved: true,
            revokeKeyFingerprint: link.fingerprint,
          });
          audit.record('duplicate-key-quarantined', 1, { priorLinkResponsive: true });
          emit(link, { t: 'revoked', ch: 0, reason: 'duplicate-overlap' });
          shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
        }
        return true;
      }
      // A pong repeated, or of no ping, answers nothing: the next ping still waits for its own.
      const answered = link.pings?.indexOf(record.at) ?? -1;
      if (link.live && answered >= 0) {
        link.pings = link.pings!.slice(answered + 1);
        reschedulePongTimeout(link);
        if (link.quiet) {
          link.quiet = false;
          link.connection?.quiet?.(false);
        }
      }
      return true;
    }
    if (t === 'bye') {
      // r4 §4.3.3: EOF, close, timeout and unmatched acknowledgements never
      // count. Only `bye { reason: 'killed', killId }` matching the in-flight
      // kill on this same authenticated link is a qualifying acknowledgement.
      if (link.awaitingKillBye && record.reason === 'killed' &&
          typeof record.killId === 'string' && record.killId === link.pendingKillId) {
        link.killAcked = true;
      }
      shutdown(link, 'disconnected', 1000);
      return true;
    }
    if (t === 'instance.bind') {
      if (!link.live || link.probing) {
        refuse(link, 'protocol-error', 'unexpected-record-before-active');
        return true;
      }
      const instanceId = record.instanceId;
      const instancePublicKey = record.instancePublicKey;
      const instanceFingerprint = record.instanceFingerprint;
      const bindNonce = record.bindNonce;
      const sig = record.sig;
      if (typeof instanceId !== 'string' || instanceId.length === 0) {
        refuse(link, 'protocol-error', 'invalid-record');
        return true;
      }
      const expectedNonce = link.bindNonce;
      const nextBindNonce = randomBytes(16).toString('base64url');
      link.bindNonce = nextBindNonce;
      const sigBytes = decodeSignature(sig);
      const parsedKey = parseRawEd25519PublicKey(instancePublicKey);
      let valid = false;
      if (expectedNonce && bindNonce === expectedNonce && sigBytes && parsedKey &&
          instanceFingerprint === formatWet2Fingerprint(parsedKey.raw)) {
        const payload = canonicalBytes({
          meshId: config.meshId,
          endpoint: config.endpoint,
          tenantId: config.tenantId,
          enrolmentRef: link.attachment!.enrolmentRef,
          nodeId: link.attachment!.nodeId,
          instanceId,
          instancePublicKey,
          bindNonce,
        });
        try {
          valid = verify(null, payload, parsedKey.key, sigBytes);
        } catch {
          valid = false;
        }
      }
      emit(link, valid
        ? { t: 'instance.bound', ch: 0, instanceId, status: 'live', bindNonce: nextBindNonce }
        : { t: 'instance.bound', ch: 0, instanceId, status: 'refused', reason: 'bad-signature', bindNonce: nextBindNonce });
      return true;
    }
    return false;
  }

  // An unavailable approval store cannot establish a final identity verdict.
  // Use the transient authority fault understood by the workstation.
  function lookup(link: Link, nodeId: string, ref: string, finish: (key: ApprovedKey | undefined) => void) {
    const unavailable = () => {
      link.checking = false;
      if (link.closed || link.probing || link.awaitingKillBye) return;
      if (hardExpired || clock.now() >= config.v1ExpiresAtMs) return enforceHardExpiry();
      refuse(link, 'auth-refused', 'broker-generation-unconfirmed');
    };
    link.checking = true;
    let result: ReturnType<typeof config.lookup>;
    try { result = config.lookup(nodeId, ref); } catch { return unavailable(); }
    const answered = (key: ApprovedKey | undefined) => {
      link.checking = false;
      finish(key);
    };
    if (result instanceof Promise) {
      void result.then(answered, unavailable).catch(() => shutdown(link, 'protocol-error', WS_POLICY_VIOLATION));
    } else answered(result);
  }

  // The signed text of a question (cluster-mesh link-query.ts). Its `t` keeps
  // a question and a connection proof from standing in for each other.
  function queryBytes(issued: IssuedChallenge, record: Record<string, unknown>): Uint8Array {
    return canonicalBytes({
      t: 'link.query', nonce: issued.nonce, meshId: config.meshId, endpoint: config.endpoint,
      tenantId: config.tenantId, serverTime: issued.serverTime, nodeId: record.nodeId,
      enrolmentRef: record.enrolmentRef, protocolVersions: record.protocolVersions, clientTime: record.clientTime,
    });
  }

  const QUERY_FIELDS = ['ch', 'clientTime', 'enrolmentRef', 'nodeId', 'protocolVersions', 's', 'signature', 't', 'v'];

  function validQuery(record: Record<string, unknown>): boolean {
    const id = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 128;
    const { signature } = record;
    return Object.keys(record).sort().join() === QUERY_FIELDS.join() && record.s === 1 &&
      record.ch === 0 && record.t === 'link.query' && typeof signature === 'string' &&
      id(record.nodeId) && id(record.enrolmentRef) && isPositiveIntArray(record.protocolVersions) &&
      record.protocolVersions.includes(2) && typeof record.clientTime === 'number' &&
      Number.isSafeInteger(record.clientTime) && record.clientTime >= 0;
  }

  // A link whose key is the asker's and that is not shut down yet, in any phase.
  function occupied(asker: Link, fingerprint: string): boolean {
    return [...open].some(other => other !== asker && other.fingerprint === fingerprint);
  }

  // Another server process is out of sight. This one may say `clear` only
  // while it holds the confirmed generation, after its predecessor barrier and
  // inside its authority window: a predecessor's link had at most 6 s of
  // authority, the barrier waits 7 s. Anything less is `occupied`.
  function servesAlone(): TrunkAuthority | boolean {
    if (hardExpired || config.clockQualified?.() === false) return false;
    if (config.generationConfirmed?.() === false || config.barrierComplete?.() === false) return false;
    if (!config.authority) return true;
    const owner = config.authority();
    return owner !== undefined && clock.now() < owner.authorityExpiresAtMs ? owner : false;
  }

  /**
   * `link.query`: verified like a connection proof (same key, same enrolment
   * reference, this hello's nonce), then answered with `link.state`. One
   * question at most, and only before the connection proof that may follow on
   * the same nonce. It opens nothing: the link keeps no key, attachment or
   * registration, and only a refusal is audited.
   */
  function receiveQuery(link: Link, record: Record<string, unknown>): void {
    const issued = link.challenge;
    if (!issued || link.query !== undefined || link.fingerprint !== undefined || link.checking) {
      link.challenge = undefined;
      return refuse(link, 'protocol-error', 'unexpected-record-before-ready');
    }
    link.query = 'pending';
    if (clock.now() - issued.issuedAt >= NONCE_TTL_MS) return refuse(link, 'auth-refused', 'challenge-expired');
    if (!validQuery(record)) return refuse(link, 'auth-refused', 'invalid-record');
    const sigBytes = decodeSignature(record.signature);
    // The workstation signs canonical base64 only (cluster-mesh link-query.ts).
    if (!sigBytes || sigBytes.toString('base64') !== record.signature) return refuse(link, 'auth-refused', 'invalid-signature');
    const signed = queryBytes(issued, record);
    lookup(link, record.nodeId as string, record.enrolmentRef as string, (approved) => {
      if (link.closed || !preAuth.has(link) || link.challenge !== issued || link.query !== 'pending') return;
      if (!approved || clock.now() >= approved.expiresAt) return refuse(link, 'auth-refused', 'identity-mismatch');
      if (clock.now() - issued.issuedAt >= NONCE_TTL_MS) return refuse(link, 'auth-refused', 'challenge-expired');
      let valid = false;
      try {
        valid = verify(null, signed, approved.publicKey, sigBytes);
      } catch {
        valid = false;
      }
      if (!valid) return refuse(link, 'auth-refused', 'invalid-signature');
      const fingerprint = computeKeyFingerprint(approved.publicKey);
      // Verified first, then every gate a connection proof meets, with its
      // refusal: a revoked key, a latch or a doubtful generation learns nothing.
      if (hardExpired || clock.now() >= config.v1ExpiresAtMs) return refuse(link, 'timebox-expired', 'v1-timebox-expired');
      if (rejectIfControlFenced(link, fingerprint)) return;
      if (config.authority) {
        const owner = config.authority();
        if (!owner || clock.now() >= owner.authorityExpiresAtMs) return refuse(link, 'auth-refused', 'broker-generation-unconfirmed');
      }
      const answer = (proven: boolean) => {
        if (link.closed || !preAuth.has(link) || link.challenge !== issued || link.query !== 'pending') return;
        link.query = 'answered';
        // A gate that closed during the shared read answers `occupied`, whatever the links.
        const { killed, quarantined } = controlState.snapshot();
        const state = proven && servesAlone() !== false && !occupied(link, fingerprint) &&
          !killed && !quarantined && !controlState.isKeyRevoked(fingerprint) ? 'clear' : 'occupied';
        emit(link, { t: 'link.state', ch: 0, nonce: issued.nonce, state });
      };
      const owner = servesAlone();
      if (owner === false || occupied(link, fingerprint)) return answer(false);
      // With shared state, the durable row must also prove that no newer
      // server claimed the generation and that every older one is fenced.
      if (!controlState.holdsLinkAuthority) return answer(true);
      if (owner === true) return answer(false);
      link.checking = true;
      void controlState.holdsLinkAuthority(owner, fingerprint).then((held) => held === true, () => false).then((held) => {
        link.checking = false;
        answer(held);
      });
    });
  }

  function receiveAuth(link: Link, record: Record<string, unknown>): void {
    // A proof sent before the answer would race the question's own lookup.
    if (link.query === 'pending') {
      link.challenge = undefined;
      return refuse(link, 'protocol-error', 'unexpected-record-before-ready');
    }
    const issued = link.challenge;
    link.challenge = undefined;
    if (!issued) return refuse(link, 'protocol-error', 'unexpected-record-before-ready');
    if (clock.now() - issued.issuedAt >= NONCE_TTL_MS) {
      return refuse(link, 'auth-refused', 'challenge-expired');
    }
    const sigBytes = decodeSignature(record.signature);
    if (!sigBytes) return refuse(link, 'auth-refused', 'invalid-signature');
    // r4 §4.3.9: refuse a legacy workstation that does not negotiate protocol
    // revision 2 (mandatory authority support) with its own refusal code.
    if (!isPositiveIntArray(record.protocolVersions) || !record.protocolVersions.includes(2)) {
      return refuse(link, 'auth-refused', 'authority-support-required');
    }
    const payload = buildSignedAuthPayload(config, issued, record);
    if (!payload) return refuse(link, 'auth-refused', 'invalid-record');

    lookup(link, record.nodeId as string, record.enrolmentRef as string, (approved) => {
      if (link.closed || !preAuth.has(link)) return;
      if (!approved || clock.now() >= approved.expiresAt) return refuse(link, 'auth-refused', 'identity-mismatch');
      if (clock.now() - issued.issuedAt >= NONCE_TTL_MS) return refuse(link, 'auth-refused', 'challenge-expired');
      authenticate(link, payload, sigBytes, approved);
    });
  }

  function duplicate(link: Link) {
    return [...live, ...probing].some(other => other.fingerprint === link.fingerprint);
  }

  function authenticate(link: Link, payload: Record<string, unknown>, sigBytes: Buffer, approved: ApprovedKey) {
    // Ed25519 signature MUST verify before any state mutation or fence inspection.
    let valid = false;
    try {
      valid = verify(null, canonicalBytes(payload), approved.publicKey, sigBytes);
    } catch {
      valid = false;
    }
    if (!valid) return refuse(link, 'auth-refused', 'invalid-signature');
    link.fingerprint = computeKeyFingerprint(approved.publicKey);
    link.approval = approved;
    link.attachment = Object.freeze({
      meshId: config.meshId, tenantId: config.tenantId, userId: config.userId,
      nodeId: payload.nodeId as string, enrolmentRef: payload.enrolmentRef as string,
    });

    if (hardExpired || clock.now() >= config.v1ExpiresAtMs) {
      return refuse(link, 'timebox-expired', 'v1-timebox-expired');
    }
    const id = randomBytes(16).toString('base64url');
    if (controlState.registerLink) {
      if (rejectIfControlFenced(link)) return;
      const owner = config.authority?.();
      if (!owner) return refuse(link, 'auth-refused', 'broker-generation-unconfirmed');
      link.checking = true;
      void controlState.registerLink(id, link.fingerprint, owner).then(registered => {
        link.checking = false;
        if (!registered) {
          if (!link.closed) refuse(link, 'auth-refused', 'broker-generation-unconfirmed');
          return;
        }
        if (link.closed) return controlState.forgetLink?.(id);
        link.trunkId = id;
        sendReady(link, approved, id);
      }).catch(() => shutdown(link, 'protocol-error', WS_POLICY_VIOLATION));
      return;
    }
    sendReady(link, approved, id);
  }

  function sendReady(link: Link, approved: ApprovedKey, trunkId: string) {
    if (rejectIfControlFenced(link)) return;

    // S6: duplicate authenticated link while a prior link is active -> quarantine both!
    if (duplicate(link)) {
      quarantineDuplicate(link);
      return;
    }

    // Cancel 60 s pre-auth nonce timeout and arm 15 s state.applied deadline.
    link.cancelPreAuth?.();
    link.cancelPreAuth = clock.schedule(APPLIED_DEADLINE_MS, () => {
      link.cancelPreAuth = undefined;
      if (preAuth.has(link)) refuse(link, 'protocol-error', 'sync-timeout');
    });

    const gen = ++linkGeneration;
    const serverTime = new Date(clock.now()).toISOString();
    const bindNonce = randomBytes(16).toString('base64url');
    link.bindNonce = bindNonce;
    // r4 §4.3.9: `ready` carries the generation authority — decimal-string
    // generations, a fresh per-trunk identity and the absolute epoch-ms deadline.
    const authority = config.authority?.();
    if (!authority || clock.now() >= authority.authorityExpiresAtMs || clock.now() >= config.v1ExpiresAtMs) {
      return refuse(link, 'auth-refused', 'broker-generation-unconfirmed');
    }
    link.trunkId = trunkId;
    const cutoff = Math.min(config.v1ExpiresAtMs, approved.expiresAt);
    if (cutoff <= clock.now()) return refuse(link, 'auth-refused', 'identity-mismatch');
    if (cutoff < config.v1ExpiresAtMs) {
      // One timer covers 24.8 days at most. A pairing may last longer.
      const awaitCutoff = (): void => {
        link.cancelApproval = clock.schedule(cutoff - clock.now(), () =>
          clock.now() < cutoff ? awaitCutoff() : shutdown(link, 'disconnected', WS_POLICY_VIOLATION));
      };
      awaitCutoff();
    }
    link.authorityExpiresAtMs = Math.min(authority.authorityExpiresAtMs, cutoff);
    link.stateGeneration = authority.stateGeneration.toString(10);
    emit(link, {
      t: 'ready',
      ch: 0,
      linkGeneration: gen,
      serverTime,
      bindNonce,
      syncGeneration: 1,
      stateSync: 'full',
      // 0.48.x ends the worker at the earliest hard deadline it has seen.
      // The shorter link cutoff still caps every grant and closes this socket.
      hardExpiresAt: new Date(Math.min(config.v1ExpiresAtMs, approved.hardExpiresAt ?? cutoff)).toISOString(),
      brokerGeneration: authority.brokerGeneration.toString(10),
      bootId: authority.bootId,
      stateGeneration: authority.stateGeneration.toString(10),
      trunkId,
      authorityExpiresAtMs: link.authorityExpiresAtMs,
    });

    // Reserve exact sequence for state.begin so AuthoritySyncStager hashes identical JCS bytes.
    const beginSeq = link.outbound.reserve();
    const stateBeginRecord = {
      v: 1,
      t: 'state.begin',
      ch: 0,
      s: beginSeq,
      syncGeneration: 1,
      stateRevision: 0,
      revocationCount: 0,
      grantCount: 0,
      partCount: 0,
    };
    const stateBeginBytes = canonicalBytes(stateBeginRecord);
    const imageSha256 = createHash('sha256').update(stateBeginBytes).digest('hex');
    link.expectedImageSha256 = imageSha256;
    link.transport.write(encodeRecord(stateBeginRecord, TRUNK_RECORD_MAX_BYTES));

    emit(link, {
      t: 'state.end',
      ch: 0,
      syncGeneration: 1,
      stateRevision: 0,
      partCount: 0,
      imageSha256,
    });
  }

  function admit(link: Link, record: Record<string, unknown>): void {
    if (!preAuth.has(link) || link.challenge || !link.expectedImageSha256) {
      return refuse(link, 'protocol-error', 'sync-state-invalid');
    }
    if (link.checking || record.ch !== 0 ||
        record.syncGeneration !== 1 ||
        record.stateRevision !== 0 ||
        record.imageSha256 !== link.expectedImageSha256) {
      return refuse(link, 'protocol-error', 'sync-state-invalid');
    }
    revalidate(link, () => activate(link));
  }

  // Re-read before activation and on each sweep. A key, service or usage
  // change invalidates the link, including a concurrent rotation during sync.
  function revalidate(link: Link, accepted?: () => void) {
    if (link.closed || link.checking || !link.attachment || !link.approval) return;
    const { nodeId, enrolmentRef: ref } = link.attachment;
    const previous = link.approval;
    lookup(link, nodeId, ref, (key) => {
      if (link.closed || link.probing || link.awaitingKillBye) return;
      if (hardExpired || clock.now() >= config.v1ExpiresAtMs) {
        enforceHardExpiry();
        return;
      }
      if (!key || !key.publicKey.equals(previous.publicKey) || key.operate !== previous.operate ||
          key.expiresAt < previous.expiresAt || clock.now() >= previous.expiresAt ||
          controlState.isKeyRevoked(link.fingerprint!)) {
        return refuse(link, 'auth-refused', 'public-key-revoked');
      }
      accepted?.();
    });
  }

  function activate(link: Link) {
    if (hardExpired || clock.now() >= config.v1ExpiresAtMs) {
      return refuse(link, 'timebox-expired', 'v1-timebox-expired');
    }
    if (rejectIfControlFenced(link)) return;
    if (duplicate(link)) {
      quarantineDuplicate(link);
      return;
    }

    preAuth.delete(link);
    link.cancelPreAuth?.();
    link.cancelPreAuth = undefined;
    live.add(link);
    link.live = true;
    emit(link, {
      t: 'state.active',
      ch: 0,
      syncGeneration: 1,
      stateRevision: 0,
      imageSha256: link.expectedImageSha256,
    });
    const approval = link.approval!;
    const allowed = mayOperateBefore(clock, Math.min(approval.expiresAt, config.v1ExpiresAtMs), controlState, link.fingerprint);
    const connection = server?.onAdmitted(link.attachment!, link.channel,
      () => !link.closed && approval.operate && !hardExpired && allowed());
    if (!connection) return shutdown(link, 'draining', 1001);
    link.connection = connection;
    scheduleHeartbeat(link);
  }

  function deliver(link: Link, record: Record<string, unknown>): void {
    // Data already in flight cannot reach the broker or preempt the removal reply.
    if (link.awaitingKillBye && (record.ch !== 0 || record.t !== 'bye')) return;
    if (record.t === 'x-sx-summary' || record.t === 'x-phone-result') {
      const bytes = summaries.get(record);
      if (bytes && link.live && !link.probing && !link.closed) link.connection?.receive(record as SummaryNotice | PhoneResult, bytes);
      return;
    }
    if (handleChannel0(link, record)) return;
    if (link.probing) return;
    if (preAuth.has(link)) {
      if (record.t === 'auth') return receiveAuth(link, record);
      if (record.t === 'link.query' && config.linkQuery) return receiveQuery(link, record);
      if (record.t === 'state.applied') return admit(link, record);
      return refuse(link, 'protocol-error', 'unexpected-record-before-active');
    }
    if (!link.live || !link.connection || !Number.isSafeInteger(record.ch)) {
      return refuse(link, 'protocol-error', 'protocol-error');
    }
    // Measure raw encoded JCS bytes on the inbound record before local translation.
    const wireBytes = canonicalBytes(record).length;
    const translated = translateInbound(record);
    link.connection.receive(translated as unknown as TrunkRecord, wireBytes);
  }

  function onChunk(link: Link, decoder: FrameDecoder, chunk: Uint8Array): void {
    if (link.closed) return;
    let records: Record<string, unknown>[];
    try {
      records = decoder.push(chunk, TRUNK_RECORD_MAX_BYTES, acceptInbound);
    } catch {
      return refuse(link, 'protocol-error', 'invalid-frame');
    }
    for (const record of records) {
      if (!link.inbound.accept(record)) return refuse(link, 'protocol-error', 'sequence-error');
      deliver(link, record);
      if (link.closed) return;
    }
  }

  return {
    keyFingerprint,

    dial(request, transport) {
      if (!isTrunkUpgrade(request) || preAuth.size >= PRE_AUTH_LIMIT) {
        transport.close(WS_POLICY_VIOLATION);
        return undefined;
      }
      const link = {
        transport,
        inbound: new LinkSequence(),
        outbound: new LinkSequence(),
        lastPongAt: clock.now(),
        live: false,
        probing: false,
        suppressChannelClose: false,
        closed: false,
        channel: {
          write: (frame: TrunkFrame) => emit(link, frame as unknown as Record<string, unknown>),
          flush: () => transport.flush(),
          close: () => { if (!link.suppressChannelClose) shutdown(link, 'disconnected', 1000); },
        },
      } as Link;

      if (controlState.snapshot().killed && rejectIfControlFenced(link)) return undefined;
      if (config.clockQualified?.() === false) {
        emit(link, { t: 'err', ch: 0, code: 'broker-generation-unconfirmed', retryable: true });
        transport.close(WS_POLICY_VIOLATION);
        return undefined;
      }
      if (hardExpired || clock.now() >= config.v1ExpiresAtMs) {
        audit.record('timebox-expired');
        emit(link, { t: 'err', ch: 0, code: 'v1-timebox-expired', retryable: false });
        transport.close(WS_POLICY_VIOLATION);
        return undefined;
      }
      if (rejectIfControlFenced(link)) return undefined;

      preAuth.add(link);
      open.add(link);
      const nonce = randomBytes(32).toString('base64url');
      const serverTime = clock.now();
      link.challenge = { nonce, issuedAt: serverTime, serverTime };
      // Review #3: arm 60 s pre-auth timeout immediately so idle sockets never lock out the workstation.
      link.cancelPreAuth = clock.schedule(NONCE_TTL_MS, () => {
        link.cancelPreAuth = undefined;
        if (preAuth.has(link)) refuse(link, 'auth-refused', link.checking ? 'broker-generation-unconfirmed' : 'challenge-expired');
      });

      const decoder = new FrameDecoder();
      transport.onMessage((chunk) => { onChunk(link, decoder, chunk); });
      transport.onClose(() => { shutdown(link, 'disconnected', 1000); });
      // SPEC §7.2 / h2a types.ts:561-570: no nodeId or enrolmentRef leaked pre-auth; numeric serverTime.
      // r4: the hello offers protocol revisions 1 and 2; only a v2 workstation
      // carries the mandatory authority support (§4.3.9).
      emit(link, {
        t: 'hello',
        ch: 0,
        protocolVersions: [1, 2],
        nonce,
        meshId: config.meshId,
        endpoint: config.endpoint,
        tenantId: config.tenantId,
        serverTime,
        ...(config.linkQuery ? { linkQuery: 1 } : {}),
      });
      return {
        get attachment() { return link.attachment; },
        socket: link.channel,
        get trunkId() { return link.trunkId ?? ''; },
      };
    },

    install(target, path) {
      if (path !== remoteMounts.trunk) throw new Error('Invalid Remote trunk mount');
      server = target;
    },

    async killAll(options = {}) {
      // §4.3.8: restrictive is unconditional and 0 ms — the local latch is set
      // before this returns, and persistence is retried in the background.
      // MAJOR-3: the targeted links stay visible to `killAckSnapshot` until
      // the combined promise settles, so the deadline answer sees per-link
      // acks even when persistence is still in flight.
      // M1-r2: `persist: false` never writes the durable latch — the kill is
      // already in PostgreSQL (heartbeat-discovered cross-broker kill).
      const persist = options.persist !== false;
      const killId = options.orderId ?? randomBytes(16).toString('base64url');
      if (!controlState.snapshot().killed) stoppedKeys.clear();
      for (const link of [...live, ...probing, ...preAuth]) if (link.fingerprint) stoppedKeys.add(link.fingerprint);
      const persistPromise: Promise<unknown> = persist ? controlState.restrict('killed', {
        orderId: killId, reason: options.reason ?? 'killed',
        ...(options.revokeKey ? {
          revokeKeyFingerprint: keyFingerprint,
          revokeAdditionalKeys: [...stoppedKeys],
        } : {}),
      }) : Promise.resolve();
      // A synchronous throw in the emit section below must not leave this
      // rejection unhandled on its way to the finally fence.
      void persistPromise.catch(() => undefined);
      // r4 §4.3.3: fresh 128-bit killId; only a matching explicit
      // `bye { reason: 'killed', killId }` on the same link counts.
      const liveLinks = [...live];
      // M1-r2: with nothing to kill, the local-only path is a no-op — in
      // particular the claim merge at boot while `killed` is already durable
      // must not fence, bump the generation, or log a false receipt.
      if (!persist && liveLinks.length === 0 && preAuth.size === 0 && probing.size === 0) {
        return { ackedByWorkstation: false };
      }
      // Only a kill that targeted links owns the ack snapshot: a concurrent
      // kill with no live links must not overwrite (or clear) the settled
      // per-link acks of the kill still in flight. fix4: the local-only
      // (persist:false) heartbeat-discovered kill does not publish either —
      // no HTTP kill route is waiting on its snapshot.
      if (persist && options.revokeKey && liveLinks.length > 0) {
        activeOrderId = killId;
        activeKillLinks = liveLinks;
      }
      const byeWaits: Promise<void>[] = [];
      // The broker-level fence runs in the finally, after `kill` is emitted
      // and every broker connection detached: in the composed wiring it
      // refreshes conn.state, which closes the trunk on the kill latch —
      // firing it first closed the socket before `kill` could be sent. The
      // finally also fences when an emit above throws synchronously, so
      // direct killAll callers never lose the 0 ms local fence.
      // m2-r2: per-link emit failures are isolated and captured — one bad
      // transport must not abort the kill to the remaining links, and the
      // outer finally always clears `activeKillLinks`. The first failure is
      // rethrown after every link was served and the fence ran (m4 contract).
      let emitFailure: unknown;
      // fix4: a boolean latch, not `??=` — a `throw null` first failure must
      // stay the reported failure instead of being overwritten by a later one.
      let hasEmitFailure = false;
      const captureEmitFailure = (e: unknown) => {
        if (!hasEmitFailure) {
          hasEmitFailure = true;
          emitFailure = e;
        }
      };
      try {
        try {
          // fix4: a throwing audit receipt must not abort the kill before
          // any live link is served — feed it into emitFailure like the
          // per-link emits below.
          if (persist) {
            try {
              audit.record('site-kill-all', 1, { opId: killId, phase: 'intent', ...config.brokerIdentity?.() });
            } catch (e) { captureEmitFailure(e); }
          }
          // Close before the broker drops leases. Even a release or an error
          // on an established link would break the silent site cut.
          if (!options.revokeKey) {
            for (const link of [...liveLinks, ...probing]) {
              try { shutdown(link, 'draining', 1000); } catch (e) { captureEmitFailure(e); }
            }
          }
          for (const link of [...preAuth]) {
            try {
              if (!link.trunkId) refuseStopped(link);
            } catch (e) { captureEmitFailure(e); }
            try {
              shutdown(link, 'draining', WS_POLICY_VIOLATION);
            } catch (e) { captureEmitFailure(e); }
          }
          for (const link of [...probing]) {
            try {
              shutdown(link, 'draining', WS_POLICY_VIOLATION);
            } catch (e) { captureEmitFailure(e); }
          }
          if (options.revokeKey) byeWaits.push(...liveLinks.map((link) => new Promise<void>((resolve) => {
            live.delete(link);
            link.live = false;
            link.killAcked = false;
            link.authoritySuppressed = true;

            let done = false;
            let cancelWait: (() => void) | undefined;
            const finish = () => {
              if (done) return;
              done = true;
              cancelWait?.();
              cancelWait = undefined;
              link.awaitingKillBye = undefined;
              link.pendingKillId = undefined;
              if (!link.closed) shutdown(link, 'draining', 1000);
              resolve();
            };
            // fix4: a throwing timer clear, broker disconnect or bye-timer
            // schedule must not abort the kill to the remaining links —
            // capture the failure, finish this link, and keep serving.
            try {
              clearLinkTimers(link);
              // Immediately detach broker connection so all leases release now,
              // without letting broker.#dropLink close the WS before `kill` -> `bye` completes.
              link.suppressChannelClose = true;
              const conn = link.connection;
              link.connection = undefined;
              conn?.disconnect();
            } catch (e) {
              captureEmitFailure(e);
              finish();
              return;
            }
            link.awaitingKillBye = finish;
            link.pendingKillId = killId;
            try {
              emit(link, {
                t: 'kill', ch: 0, killId,
                ...(options.reason ? { reason: options.reason } : {}),
              });
            } catch (e) {
              // m2-r2: a throwing transport must not strand this link open
              // (no bye timer is armed after the throw) — finish it now.
              captureEmitFailure(e);
              finish();
              return;
            }
            if (link.closed) {
              finish();
              return;
            }
            try {
              cancelWait = clock.schedule(KILL_BYE_WAIT_MS, finish);
            } catch (e) {
              captureEmitFailure(e);
              finish();
            }
          })));
        } finally {
          config.onFenceLocal?.('killed');
        }
        await Promise.all([persistPromise, ...byeWaits]);
        if (hasEmitFailure) throw emitFailure;
        // §4.3.3: workstation acknowledgement reported separately from fencing
        // and persistence — the HTTP kill route answers it as `workstationAcked`.
        // With several targeted links, EVERY one must have acknowledged.
        return { ackedByWorkstation: liveLinks.length > 0 && liveLinks.every((link) => link.killAcked === true) };
      } finally {
        if (activeKillLinks === liveLinks) activeKillLinks = undefined;
      }
    },

    killAckSnapshot(orderId) {
      const targeted = orderId && activeOrderId !== orderId ? [] : activeKillLinks ?? [];
      return { ackedByWorkstation: targeted.length > 0 && targeted.every((link) => link.killAcked === true) };
    },

    renewAuthority(authority) {
      // r4 §4.3.9: a renewal is accepted only on the matching live authenticated
      // trunks with the same generation/boot/state identity, must represent a
      // strictly newer valid deadline, cannot outlive the v1 hard expiry,
      // cannot reactivate an expired/cancelled/revoked window, and never
      // renews the controller lease's independent deadline.
      if (hardExpired || clock.now() >= config.v1ExpiresAtMs || clock.now() >= authority.authorityExpiresAtMs) return 0;
      // A renewal can never outlive the v1 hard expiry.
      if (authority.authorityExpiresAtMs > config.v1ExpiresAtMs) return 0;
      const current = config.authority?.();
      if (!current || current.brokerGeneration !== authority.brokerGeneration ||
          current.bootId !== authority.bootId || current.stateGeneration !== authority.stateGeneration) {
        return 0;
      }
      let renewed = 0;
      for (const link of [...live]) {
        if (link.probing || link.authoritySuppressed) continue;
        if (!link.approval) continue;
        const deadline = Math.min(authority.authorityExpiresAtMs, link.approval.expiresAt);
        if (deadline <= clock.now() || (link.authorityExpiresAtMs !== undefined && deadline <= link.authorityExpiresAtMs)) {
          continue;
        }
        const trunkId = link.trunkId;
        if (!trunkId) continue;
        // Row 18 (amendment 6): `stateGeneration` is fixed for the life of a link.
        // h2a keeps `===` on it, so a renewal carrying a drifted generation would
        // fence the whole runner. Close the link and let it re-handshake instead.
        if (link.stateGeneration !== authority.stateGeneration.toString(10)) {
          emit(link, { t: 'err', ch: 0, code: 'broker-generation-unconfirmed', retryable: true });
          shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
          continue;
        }
        // MINOR-4: the recorded deadline advances only when the frame was
        // actually written — a failed emit must not pretend the workstation
        // holds a renewal it never received.
        if (emit(link, {
          t: 'authority.renew',
          ch: 0,
          brokerGeneration: authority.brokerGeneration.toString(10),
          bootId: authority.bootId,
          stateGeneration: authority.stateGeneration.toString(10),
          trunkId,
          authorityExpiresAtMs: deadline,
        })) {
          link.authorityExpiresAtMs = deadline;
          renewed += 1;
        }
      }
      return renewed;
    },

    enforceHardExpiry,
    sweep() {
      if (clock.now() >= config.v1ExpiresAtMs) enforceHardExpiry();
      else for (const link of live) revalidate(link);
    },

    closeTrunk(reason: 'superseded' | 'unconfirmed') {
      // §4.3.9: an unconfirmed or superseded generation closes every trunk link.
      for (const link of [...live, ...preAuth, ...probing]) {
        emit(link, {
          t: 'err', ch: 0,
          code: reason === 'superseded' ? 'broker-superseded' : 'broker-generation-unconfirmed',
          retryable: reason !== 'superseded',
        });
        shutdown(link, 'protocol-error', WS_POLICY_VIOLATION);
      }
      config.onGenerationLost?.(reason);
    },

    activeLinkCount: () => live.size,

    close() {
      cancelTimeboxTimer?.();
      cancelTimeboxTimer = undefined;
      // Links held only by an in-flight kill are no longer in `live`: close
      // them too, or their socket and bye-wait timer outlive the adapter.
      for (const link of [...live, ...(activeKillLinks ?? []), ...preAuth, ...probing]) {
        shutdown(link, 'draining', 1001);
      }
    },
  };
}
