// Trunk protocol v1 link owner (DESIGN-state-model.md §1.1, §1.2, §2, §3.1;
// SPEC_EVOL_REMOTE_FASTLANE.md §7.1, §7.2, §7.5): a link is one state
// machine, not a collection of independently synchronized services. The
// owner is the sole authority over the authenticated identity, the
// connection generation, the activation phase and its deadline, both
// directional `s` spaces, the authority image and the terminal bindings.
//
// Surfaces borrow immutable snapshots and receive owner-issued capabilities
// bound to the generation and the endpoint role. There is no public mutable
// gate, sequencer or registry: every capability use rechecks currentness, so
// an old transport, an old capability or a delayed completion of a previous
// generation can never mutate the replacement link (§1.2, I1–I8).
import { randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  createTrunkCatalogueReducer,
  type TrunkAttachmentScope,
  type TrunkCatalogueSlice,
  type TrunkCatalogueStaging,
  type TrunkCatalogueStagingOptions,
  type TrunkCatalogueTruncationAudit,
} from './catalogue.js';
import type { TrunkVerifyAuthResult } from './handshake.js';
import { verifyTrunkInstanceBind } from './handshake.js';
import {
  createTrunkLinkSequencer,
  type TrunkSequenceSnapshot,
} from './seq.js';
import {
  createTrunkAuthorityStaging,
  TRUNK_ACTIVATION_DEADLINE_MS,
  type TrunkAuthorityStaging,
} from './state-sync.js';
import {
  buildTrunkTermInSync,
  buildTrunkTermOpen,
  buildTrunkTermOpened,
  createTrunkTerminalTable,
  isTrunkTerminalChannelNumber,
  TRUNK_TERM_CHUNK_MAX_RAW_BYTES,
  TRUNK_TERM_DEFAULT_CHANNEL,
  type TrunkTerminalChannel,
  type TrunkTerminalChannelState,
  type TrunkTerminalTable,
} from './terminal.js';
import { validateTrunkEnvelope, validateTrunkRecord } from './records.js';
import { TRUNK_RECORD_MAX_BYTES, trunkRecordJcsBytes } from './wire.js';
import {
  createRemoteChannelCreditWindow,
  REMOTE_CATALOGUE_RECORD_MAX_BYTES,
  type RemoteCreditGrant,
} from '../remote/credit-baseline.js';
import type { FrameDecision } from '../sessions/relay-credit.js';
import {
  isTrunkLifecycleRecord,
  trunkInboundVerdict,
  trunkOutboundVerdict,
  type TrunkLinkPhase,
  type TrunkLinkRole,
  type TrunkRecordVerdict,
} from './lifecycle.js';

/** §7.1: `s` is scoped per hop and per direction; one trunk link has exactly these two. */
export type TrunkLinkDirection = 'node-to-app' | 'app-to-node';

/** §2.1: the endpoint role and the lifecycle phases live in the matrix module. */
export type { TrunkLinkPhase, TrunkLinkRole } from './lifecycle.js';

export type TrunkOpenVerdict = { ok: true } | { ok: false; code: 'sync-state-invalid' };

export interface TrunkLinkTermination {
  readonly code: string;
  /** True when the record was never admitted (§7.2 pre-activation traffic). */
  readonly preAdmission: boolean;
}

/** The exact transport instance of one generation (§1.2). */
export interface TrunkTransport {
  readonly id: string;
  readonly generation: number;
}

/**
 * §1.2: the lifecycle-controller credential of one generation. It is a
 * separate authority from operational capabilities: only its holder may
 * replace or terminate the generation, and only the exact owner-issued
 * object counts — a structurally equal copy is a forgery.
 */
export interface TrunkLifecycleToken {
  readonly generation: number;
}

export interface TrunkLinkOwnerOptions {
  /** §7.2: the link's authenticated attachment; defensively copied at admission. */
  readonly attachment: TrunkAttachmentScope;
  /** §7.2: the authenticated node set of that attachment; defensively copied too. */
  readonly authorizedNodes: readonly string[];
  /** §2.1: the local endpoint role of this hop. */
  readonly role: TrunkLinkRole;
  /** Activation-deadline source (I4: the deadline is checked, never trusted to a timer). */
  readonly now?: () => number;
  readonly deadlineMs?: number;
  /** App-side Clause 17 verifier for this attachment and its enrolled key. */
  readonly verifyAuth?: (record: Readonly<Record<string, unknown>>) => TrunkVerifyAuthResult;
  /** Synchronous read of durable authority, serialized with attachment updates. */
  readonly currentAuthorityRevision?: () => number;
  /**
   * §7.2 Clause 4: the enrolled Ed25519 key of an instance of this
   * attachment, or null when the instance is unknown. The asserted key of an
   * `instance.bind` never authorizes itself.
   */
  readonly instanceKeyOf?: (instanceId: string) => Uint8Array | null;
}

/** An immutable view of the whole aggregate (I2: no partially reset state is observable). */
export interface TrunkLinkSnapshot {
  readonly generation: number;
  readonly role: TrunkLinkRole;
  readonly phase: TrunkLinkPhase;
  readonly attachment: TrunkAttachmentScope;
  readonly authorizedNodes: readonly string[];
  readonly activationDeadlineAt: number | null;
  readonly syncGeneration: number | null;
  /** True while a complete authority image is applied in this generation. */
  readonly authorityActive: boolean;
  readonly authorityPending: boolean;
  readonly sequences: TrunkSequenceSnapshot;
  readonly termination: TrunkLinkTermination | null;
}

/**
 * §1.2: an opaque, owner-issued capability. It binds the owner identity, the
 * generation, the authenticated attachment and the local role, and every use
 * rechecks currentness: possessing a credential from a previous generation is
 * insufficient. A capability carries no sequence mutation (review F1): it
 * reads prospective state (`peek`) and authorizes dispatcher submissions —
 * allocation and observation happen only inside the owner's commands.
 */
export interface TrunkLinkCapability {
  readonly purpose: string;
  readonly direction: TrunkLinkDirection;
  /** Prospective next outbound `s` of this direction; mutates nothing. */
  peek(): number;
  generation(): number;
  assertOpen(): TrunkOpenVerdict;
  assertActive(): TrunkOpenVerdict;
  attachment(): TrunkAttachmentScope;
  isNodeAuthorized(nodeId: string): boolean;
  snapshot(): TrunkLinkSnapshot;
}

export type TrunkLinkOperations = Pick<TrunkLinkOwner,
  'dispatchOutbound' | 'bindTerminal' | 'openTerminal' | 'reopenTerminal' | 'closeTerminal' | 'translateResume'>;

/** §4.1: a requester-side allocation; the owner authorizes it before the table records it. */
export interface TrunkLinkTerminalBindRequest {
  readonly attachment: TrunkAttachmentScope;
  readonly sid: string;
  /** The node the authenticated attachment authorizes — never a self-declared peer. */
  readonly nodeId?: string;
  readonly ch?: number;
  readonly mode?: 'open' | 'resume';
  readonly afterSeq?: number | null;
  readonly receivedSegBytes?: number;
}

/**
 * §1.2/§4.1: an opaque, owner-issued binding handle. It cannot be renewed,
 * transferred or forged: every use rechecks the owner's generation, its
 * termination and the current table, so a handle of a closed binding or an
 * obsolete generation is a permanent refusal (I13).
 */
export interface TrunkTerminalHandle {
  readonly ch: number;
  readonly sid: string;
  readonly nodeId: string;
  readonly generation: number;
  isCurrent(): boolean;
  state(): Exclude<TrunkTerminalChannelState, 'UNALLOCATED'>;
  channel(): TrunkTerminalChannel | null;
}

export type TrunkLinkTerminalRefusal =
  | { ok: false; code: 'sync-state-invalid' }
  | { ok: false; code: 'terminal-cross-attachment' }
  | { ok: false; code: 'terminal-node-mismatch' }
  | { ok: false; code: 'terminal-channel-invalid' }
  | { ok: false; code: 'terminal-channel-mismatch' }
  | { ok: false; code: 'terminal-unauthorized' };

export type TrunkLinkTerminalBind =
  | { ok: true; handle: TrunkTerminalHandle; channel: TrunkTerminalChannel }
  | TrunkLinkTerminalRefusal;

/** Payload of an authorized `term.opened` confirmation (§7.2, §4.1). */
export interface TrunkLinkTerminalOpen {
  /** Cross-checks only: the binding fixes the session, the node and the channel. */
  readonly sid?: string;
  readonly nodeId?: string;
  readonly ch?: number;
  readonly generation: number;
  readonly incarnation: number;
  readonly status: string;
  readonly latestSeq: number;
  readonly gap: boolean;
  readonly modePrefix: string;
  readonly controllerEpoch: number;
  readonly holderKind: 'human' | 'automation' | 'remote' | 'none';
  readonly size: { readonly cols: number; readonly rows: number };
}

/** Payload of an authorized trunk re-open of a bound channel (§7.5). */
export interface TrunkLinkTerminalReopen {
  /** Cross-checks only: the binding fixes the session, the node and the channel. */
  readonly sid?: string;
  readonly nodeId?: string;
  readonly ch?: number;
  readonly mode: 'observe' | 'control';
  readonly afterSeq: number | null;
  readonly receivedSegBytes: number;
  readonly cols: number;
  readonly rows: number;
}

export type TrunkLinkTerminalDispatch =
  | { ok: true; record: Record<string, unknown>; channel: TrunkTerminalChannel }
  | { ok: false; code: string };

/** §4.2: the closure of one binding, which destroys that channel's ledger. */
export type TrunkLinkTerminalClose =
  | { readonly ok: true; readonly ch: number; readonly sid: string }
  | { readonly ok: false; readonly code: string };

/** §7.2: a browser `resume` plus the app-side trunk mapping it resolves to. */
export interface TrunkLinkTerminalResume {
  readonly sid: string;
  /** §7.2: required on browser→app; resolved inside the authenticated attachment. */
  readonly nodeId: string;
  readonly ch?: number;
  readonly mode: 'observe' | 'control';
  readonly afterSeq: number | null;
  readonly receivedSegBytes: number;
  readonly cols: number;
  readonly rows: number;
  readonly epoch: number | null;
  readonly lastAckedInSeq: number;
  /** §7.5: the host generation and incarnation the browser resumed from. */
  readonly generation: number;
  readonly incarnation: number;
}

export type TrunkLinkTerminalTranslation =
  | {
    ok: true;
    handle: TrunkTerminalHandle;
    channel: TrunkTerminalChannel;
    records: readonly Record<string, unknown>[];
  }
  | { ok: false; code: string };

/** §3.1: the single inbound verdict. Observation is reported, never inferred. */
export interface TrunkInboundAcceptance {
  readonly ok: true;
  readonly observed: true;
  /** Records the owner emitted as a consequence of the accepted record. */
  readonly emitted: readonly Record<string, unknown>[];
}

export interface TrunkInboundRefusal {
  readonly ok: false;
  readonly code: string;
  /** True when the inbound `s` was consumed exactly once for this record. */
  readonly observed: boolean;
  /** True when the refusal closed the link. */
  readonly terminated: boolean;
  /** True when the record was refused before admission (§7.2). */
  readonly preAdmission: boolean;
}

export type TrunkInboundResult = TrunkInboundAcceptance | TrunkInboundRefusal;

/** §3.3: a locally originated record, emitted only once every check passed. */
export type TrunkOutboundResult =
  | {
    readonly ok: true;
    readonly record: Record<string, unknown>;
    readonly s: number;
    /** §7.4: the ledger commit of a credit-lane record — ordinal and cumulative bytes. */
    readonly credit?: { readonly ch: number; readonly ordinal: number; readonly cumulativeBytes: number };
  }
  | { readonly ok: false; readonly code: string };

/**
 * §4.2: the immutable state of one credit ledger — a subordinate entry of the
 * owner's channel table, keyed by channel and credited data direction. The
 * §7.4 units are the record ordinal and the raw UTF-8 bytes on a terminal
 * channel, `catSeq` and the encoded JCS bytes on the catalogue channel.
 */
export interface TrunkLinkCreditLedger {
  readonly ch: number;
  readonly direction: TrunkLinkDirection;
  readonly generation: number;
  /** §4.2/I14: the immutable allocation this ledger entry belongs to. */
  readonly allocationId: number;
  readonly creditRevision: number;
  readonly nextOrdinal: number;
  readonly cumulativeRecords: number;
  readonly cumulativeBytes: number;
  readonly receivedThroughSeq: number;
  readonly receivedThroughBytes: number;
  readonly sendLimitSeq: number;
  readonly sendLimitBytes: number;
}

/** §7.2: the binding outcome of an instance on this connection. */
export type TrunkInstanceStatus = 'live' | 'refused' | 'revoked';

/** §7.2: the app's single answer to a propagation push. */
export interface TrunkPropagationAck {
  readonly status: string;
  readonly reason: string;
}

export interface TrunkLinkOwner {
  /** Pass this view and a dedicated capability to operational surfaces. */
  operations(): TrunkLinkOperations;
  attachment(): TrunkAttachmentScope;
  authorizedNodes(): readonly string[];
  isNodeAuthorized(nodeId: string): boolean;
  generation(): number;
  role(): TrunkLinkRole;
  phase(): TrunkLinkPhase;
  syncGeneration(): number | null;
  deadlineAt(): number | null;
  snapshot(): TrunkLinkSnapshot;
  /** The current transport instance; a record from any other one is never observed. */
  transport(): TrunkTransport;
  /** §1.2: the lifecycle-controller credential of the current generation. */
  lifecycleToken(): TrunkLifecycleToken;
  /** §2.2/§7.5: install a fresh generation, only with the current lifecycle token. */
  beginGeneration(nextGeneration: number, lifecycleToken: TrunkLifecycleToken): TrunkTransport;
  issueCapability(input: {
    readonly purpose: string;
    readonly direction: TrunkLinkDirection;
    readonly transport?: TrunkTransport;
    readonly channel?: number;
  }): TrunkLinkCapability;
  /** §4.1/§7.2: the only terminal allocation entry of this generation. */
  bindTerminal(
    capability: TrunkLinkCapability,
    input: TrunkLinkTerminalBindRequest,
  ): TrunkLinkTerminalBind;
  /** The binding of a channel identity, or null when the gate exposes none. */
  binding(ch: number): TrunkTerminalChannel | null;
  /** The binding of a session inside this generation; never authorizes by itself. */
  bindingForSid(sid: string): TrunkTerminalChannel | null;
  openTerminal(
    capability: TrunkLinkCapability,
    handle: TrunkTerminalHandle,
    input: TrunkLinkTerminalOpen,
  ): TrunkLinkTerminalDispatch;
  reopenTerminal(
    capability: TrunkLinkCapability,
    handle: TrunkTerminalHandle,
    input: TrunkLinkTerminalReopen,
  ): TrunkLinkTerminalDispatch;
  /** §4.2: close one binding of this generation, destroying its credit ledger. */
  closeTerminal(
    capability: TrunkLinkCapability,
    handle: TrunkTerminalHandle,
    input?: { readonly sid?: string; readonly ch?: number },
  ): TrunkLinkTerminalClose;
  /** §4.2: the ledger of one channel and credited data direction, or null. */
  creditLedger(ch: number, direction: TrunkLinkDirection): TrunkLinkCreditLedger | null;
  /** §7.4: apply the receiver's absolute grant to that channel's ledger. */
  applyCredit(capability: TrunkLinkCapability, grant: RemoteCreditGrant): FrameDecision;
  /**
   * §7.2/§7.5: translate a browser `resume` into the prescribed trunk records —
   * `term.open` always, `term.in.sync` when the resume carries an epoch — on a
   * fresh connection-local binding. Never emits `resume` on the trunk.
   */
  translateResume(
    capability: TrunkLinkCapability,
    input: TrunkLinkTerminalResume,
  ): TrunkLinkTerminalTranslation;
  /** The single activation predicate every operational entry consults (§2.1). */
  assertActive(): TrunkOpenVerdict;
  /** §3.1: the one inbound entry of this connection. */
  dispatchInbound(transport: TrunkTransport, record: unknown): TrunkInboundResult;
  /** §3.3: the one outbound entry; a refused candidate consumes no `s`. */
  dispatchOutbound(capability: TrunkLinkCapability, candidate: unknown): TrunkOutboundResult;
  /** Install a catalogue reducer for this generation and capture its admission handle. */
  attachCatalogue(options: Pick<TrunkCatalogueStagingOptions, 'nodeId' | 'snapshotMaxJcsBytes' | 'onTruncatedRows'>): TrunkCatalogueStaging;
  /** §4.3/I16: the committed catalogue slice of a node, read from the owner. */
  catalogueSlice(nodeId: string): TrunkCatalogueSlice | null;
  /** §7.2: a slice is only ever readable inside the authenticated attachment. */
  catalogueSliceFor(scope: TrunkAttachmentScope, nodeId: string): TrunkCatalogueSlice | null;
  /** §7.2: the subscription state of this connection, never a durable one. */
  watching(): boolean;
  /** §7.2: the last binding outcome of an instance on this connection, or null. */
  instanceStatus(instanceId: string): TrunkInstanceStatus | null;
  /** §7.2: the current single-use instance challenge of this generation, or null. */
  instanceNonce(): string | null;
  /** §7.2: the stateRevision that fences propagation, or null when unfenced. */
  propagationFence(): number | null;
  /** §7.2: the app's answer to a push, keyed by its transfer id. */
  propagationAck(xferId: string): TrunkPropagationAck | null;
  /**
   * §2.2/I4: fenced deadline expiration for timer callbacks. Only the
   * exact generation and synchronization-attempt tokens may expire the
   * link; a stale timer is a no-op. Returns true when it terminated.
   */
  expireIfDue(expected: {
    readonly generation: number;
    readonly syncGeneration: number | null;
  }): boolean;
  /**
   * §3.3: pending writes in wire order. Records are deep-frozen detached copies.
   */
  admittedOutbound(): readonly Record<string, unknown>[];
  /** Settle only the current queue head, on the transport it was admitted for. */
  settleOutbound(transport: TrunkTransport, record: Record<string, unknown>, delivered: boolean): boolean;
  terminate(code: string, options: {
    readonly preAdmission?: boolean;
    readonly lifecycleToken: TrunkLifecycleToken;
  }): void;
  termination(): TrunkLinkTermination | null;
}

/**
 * Lot B: the matrix in `lifecycle.ts` decides admission. Every operational
 * family (catalogue, terminal, credit, instance, propagation, watch) still
 * keeps its domain algorithm in its own module: the link observes the slot
 * and refuses the record as not admitted until that owner is wired (Lots C–E).
 */

/**
 * §8: the two gate verdicts are shared immutable values, so a capability or a
 * member that reports one can never be written through.
 */
const OPEN: TrunkOpenVerdict = Object.freeze({ ok: true });
const CLOSED = (): TrunkOpenVerdict => Object.freeze({ ok: false, code: 'sync-state-invalid' });
/** §8: the frozen empty emission list every accepted record without output reports. */
const NO_RECORDS: readonly Record<string, unknown>[] = Object.freeze([]);
/**
 * §8: a member result is frozen at its own boundary. The records, bindings,
 * handles and capabilities it carries are already detached and frozen; the
 * wrapper a caller receives must not be writable either.
 */
const frozenOutcome = <T>(value: T): T =>
  (typeof value === 'object' && value !== null && !Object.isFrozen(value)
    ? Object.freeze(value) as T
    : value);
const MAX_OUTBOUND_BYTES = 1024 * 1024;
const isCatalogueRecord = (type: unknown): boolean =>
  type === 'cat.snapshot.part' || type === 'cat.snapshot.end' || type === 'cat.delta';
const isClosure = (type: unknown): boolean =>
  type === 'revoked' || type === 'superseded' || type === 'kill' || type === 'bye';

const isIdentifier = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

const copyScope = (attachment: TrunkAttachmentScope): TrunkAttachmentScope => {
  if (
    !attachment
    || !isIdentifier(attachment.meshId)
    || !isIdentifier(attachment.tenantId)
    || !isIdentifier(attachment.enrolmentRef)
  ) {
    throw new TypeError('trunk link requires an authenticated attachment (§7.2)');
  }
  return Object.freeze({
    meshId: attachment.meshId,
    tenantId: attachment.tenantId,
    enrolmentRef: attachment.enrolmentRef,
  });
};

const copyNodes = (nodes: readonly string[]): readonly string[] => {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new TypeError('trunk link requires the authenticated node set of its attachment (§7.2)');
  }
  for (const nodeId of nodes) {
    if (!isIdentifier(nodeId)) {
      throw new TypeError('trunk link requires the authenticated node set of its attachment (§7.2)');
    }
  }
  return Object.freeze([...nodes]);
};

const directionOf = (role: TrunkLinkRole): {
  readonly inbound: TrunkLinkDirection;
  readonly outbound: TrunkLinkDirection;
} => (role === 'node'
  ? { inbound: 'app-to-node', outbound: 'node-to-app' }
  : { inbound: 'node-to-app', outbound: 'app-to-node' });

/** §7.2: the exact image identity an acknowledgement or activation must match. */
interface TrunkSyncTuple {
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly imageSha256: string;
}

const tupleOf = (fields: TrunkSyncTuple): TrunkSyncTuple => ({
  syncGeneration: fields.syncGeneration,
  stateRevision: fields.stateRevision,
  imageSha256: fields.imageSha256,
});

const matchesTuple = (fields: Record<string, unknown>, tuple: TrunkSyncTuple): boolean =>
  fields.syncGeneration === tuple.syncGeneration
  && fields.stateRevision === tuple.stateRevision
  && fields.imageSha256 === tuple.imageSha256;

/** A validated candidate without its prospective `s`, for dispatcher admission. */
const stripSequence = (record: Record<string, unknown>): Record<string, unknown> => {
  const { s: _ignored, ...rest } = record;
  return rest;
};

/**
 * §8: a value the owner hands out is detached. A plain graph is frozen to the
 * leaves, so no caller can write through a copy that happens to share a nested
 * object, and a capability object is frozen at its own boundary.
 */
const freezeDetached = <T>(value: T): T => {
  if (typeof value !== 'object' || value === null) return value;
  for (const child of Object.values(value)) freezeDetached(child);
  Object.freeze(value);
  return value;
};

/** §3.3: an admitted record is detached from the candidate and deep-frozen. */
const freezeAdmittedRecord = (record: Record<string, unknown>): Record<string, unknown> =>
  freezeDetached(JSON.parse(JSON.stringify(record)) as Record<string, unknown>);

export function createTrunkLinkOwner(options: TrunkLinkOwnerOptions): TrunkLinkOwner {
  const attachment = copyScope(options?.attachment);
  const nodes = copyNodes(options.authorizedNodes);
  const role = options.role;
  if (role !== 'node' && role !== 'app') {
    throw new TypeError('trunk link requires the local endpoint role (§2.1)');
  }
  const directions = directionOf(role);
  const now = options.now ?? (() => Date.now());
  const verifyAuth = options.verifyAuth;
  const currentAuthorityRevision = options.currentAuthorityRevision;
  const deadlineMs = options.deadlineMs ?? TRUNK_ACTIVATION_DEADLINE_MS;
  const instanceKeyOf = options.instanceKeyOf;
  const authorized = new Set(nodes);

  let generation = 1;
  // §1.2/F2: transport and lifecycle identities are exact owner-issued
  // objects with opaque ids — currentness is reference equality, never a
  // predictable string or a bare generation number.
  let transportToken: TrunkTransport = Object.freeze({
    id: randomBytes(16).toString('base64url'),
    generation,
  });
  let lifecycleTokenCurrent: TrunkLifecycleToken = Object.freeze({ generation });
  let phase: TrunkLinkPhase = 'HANDSHAKING';
  let deadlineAt: number | null = null;
  let syncGeneration: number | null = null;
  let terminated: TrunkLinkTermination | null = null;
  // §7.2 synchronization substates (review F3/F4/F6): the handshake must
  // complete before ready, a begin is admitted only as the next monotonic
  // attempt, and activation needs the peer acknowledgement for the exact
  // staged image — never the acknowledgement alone, never the image alone.
  let challenge: Record<string, unknown> | null = null;
  let authenticated = false;
  let bindNonce: string | null = null;
  let lastBeginGeneration: number | null = null;
  let syncInFlight = false;
  let peerAck: TrunkSyncTuple | null = null;
  let appliedEmitted: TrunkSyncTuple | null = null;
  // §3.1/I8: one serialized command boundary per entry. The clock is
  // sampled once, before any mutation, and every predicate inside the
  // command reads that sample — the injected now() never runs mid-commit.
  let inCommand = false;
  let commandSampleAt: number | null = null;
  // §3.3: the ordered outbound admission log of this generation.
  const admitted: Record<string, unknown>[] = [];
  let admittedBytes = 0;
  let statePageQueued = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  // §4.3/I16: the owner holds the only catalogue reducer of this connection.
  // It exists from the first generation — a receiver attaches a surface to it
  // instead of installing a second sequence space — and a generation
  // transition retires it in place, so committed slices stay readable as
  // stale history.
  const catalogueConfiguration: {
    readonly attachment: TrunkAttachmentScope;
    nodeId?: string;
    snapshotMaxJcsBytes?: number;
    onTruncatedRows?: (event: TrunkCatalogueTruncationAudit) => void;
  } = { attachment };
  const catalogue = createTrunkCatalogueReducer(catalogueConfiguration);
  let catalogueAttached = false;
  // §7.2: watch, instance binding and propagation are connection-local
  // families of this generation — a reconnect clears all three (§2.2/I5).
  let watching = false;
  let instanceNonce: string | null = null;
  const instanceStatus = new Map<string, TrunkInstanceStatus>();
  let propagationFence: number | null = null;
  const propAcks = new Map<string, TrunkPropagationAck>();

  // §7.1: `s` increases by exactly one per direction across every channel
  // and record type of the link, so both counters live here and nowhere else.
  const sequences = {
    'node-to-app': createTrunkLinkSequencer(generation),
    'app-to-node': createTrunkLinkSequencer(generation),
  } as const;

  // Owner-issued capabilities, resolved by object identity: an object that
  // was not issued here is not a capability (unforgeable through the API).
  const capabilityTokens = new WeakMap<object, {
    readonly transport: TrunkTransport;
    readonly direction: TrunkLinkDirection;
    readonly purpose: string;
    readonly channel?: number;
    readonly allocationId?: number;
  }>();

  // §7.2: activation is a derived predicate over the phase, never an
  // independently writable flag, and the deadline is enforced at or beyond
  // it even when no timer callback has run (I4).
  const sampleNow = (): number => commandSampleAt ?? now();
  const expiredAt = (at: number): boolean =>
    (phase === 'INITIAL_SYNC' || phase === 'REFRESHING')
    && deadlineAt !== null
    && at >= deadlineAt;
  const enterCommand = (): void => {
    inCommand = true;
    const atEntry = generation;
    try {
      commandSampleAt = now();
    } catch (error) {
      inCommand = false;
      commandSampleAt = null;
      throw error;
    }
    if (generation !== atEntry) {
      inCommand = false;
      commandSampleAt = null;
      throw new RangeError('trunk link generation changed during clock sample (§3.1)');
    }
  };
  const exitCommand = (): void => {
    inCommand = false;
    commandSampleAt = null;
  };
  const expired = (): boolean => {
    if (deadlineAt === null) return false;
    if (inCommand) return commandSampleAt === null || expiredAt(commandSampleAt);
    enterCommand();
    try {
      return expiredAt(sampleNow());
    } finally {
      exitCommand();
    }
  };
  const assertActive = (): TrunkOpenVerdict =>
    (terminated === null && phase === 'ACTIVE' ? OPEN : CLOSED());
  // §7.2: established operational traffic is permitted while the link is
  // optimizing authority as well, so the operational predicate is broader
  // than the activation predicate itself.
  const assertOpen = (): TrunkOpenVerdict =>
    (terminated === null && !expired() && (phase === 'ACTIVE' || phase === 'REFRESHING')
      ? OPEN
      : CLOSED());

  // §4.1: exactly one authoritative channel table per hop generation. It
  // carries no gate and no generation source of its own — the owner installs a
  // fresh table per generation, so a replaced binding is gone rather than
  // reusable (I13), and authorizes every entry the table only records.
  let table: TrunkTerminalTable = createTrunkTerminalTable(generation);
  const handles = new Map<number, TrunkTerminalHandle>();
  const pendingResumes = new Map<number, {
    readonly capability: TrunkLinkCapability;
    readonly generation: number;
    readonly incarnation: number;
    readonly epoch: number | null;
  }>();
  // §1.2: only handles this owner issued are handles (unforgeable through the API).
  const issuedHandles = new WeakSet<object>();

  // §4.2: credit ledgers are subordinate entries of this generation's channel
  // table, keyed by channel and credited data direction. Only the trunk's
  // sending hop keeps one: the app grants the node's window (§7.4 rule 2), so
  // an app link has no sender ledger at all.
  const creditDirection = (): TrunkLinkDirection | null =>
    (directions.outbound === 'node-to-app' ? 'node-to-app' : null);
  const ledgerKey = (ch: number, direction: TrunkLinkDirection): string => `${ch}\u0000${direction}`;
  interface CreditLedgerEntry {
    readonly ch: number;
    readonly hopId: string;
    readonly direction: TrunkLinkDirection;
    // §4.2/I14: capabilities are bound to this allocation, never to the
    // channel id alone, so closing the allocation invalidates every
    // capability handed out for it even when the channel is reallocated.
    readonly allocationId: number;
    readonly window: ReturnType<typeof createRemoteChannelCreditWindow>;
  }
  let nextAllocationId = 0;
  const ledgers = new Map<string, CreditLedgerEntry>();
  const ledgerFor = (ch: number): CreditLedgerEntry | null => {
    const direction = creditDirection();
    return direction === null ? null : (ledgers.get(ledgerKey(ch, direction)) ?? null);
  };
  // §7.4: the encoded cap is per channel class — 8 192 bytes on ch = 1 and the
  // full 32 768-byte trunk bound on an allocated terminal channel.
  const creditBytesCap = (ch: number): number =>
    (isTrunkTerminalChannelNumber(ch) ? TRUNK_RECORD_MAX_BYTES : REMOTE_CATALOGUE_RECORD_MAX_BYTES);
  const installLedger = (ch: number): void => {
    const direction = creditDirection();
    if (direction === null) return;
    const key = ledgerKey(ch, direction);
    if (ledgers.has(key)) return;
    const hopId = `trunk:${attachment.enrolmentRef}`;
    nextAllocationId += 1;
    ledgers.set(key, {
      ch,
      hopId,
      direction,
      allocationId: nextAllocationId,
      window: createRemoteChannelCreditWindow({
        hopId,
        direction: 'node-to-app',
        ch,
        linkGeneration: generation,
        maxRecordBytes: creditBytesCap(ch),
      }),
    });
  };
  // §4.2: construction installs no ledger. The catalogue ledger's exclusive
  // installation transition is activation (the inbound `state.active` on the
  // sending hop); a terminal ledger appears only with its allocation.


  // §1.2: an opaque binding handle whose every use rechecks the owner.
  const handleFor = (binding: TrunkTerminalChannel): TrunkTerminalHandle => {
    const cached = handles.get(binding.ch);
    if (cached !== undefined) return cached;
    const issuedGeneration = generation;
    // §4.1/I13: the handle is bound to its allocation registration, so a
    // reallocated channel never revives a retained handle of the old binding.
    let handle: TrunkTerminalHandle;
    const current = (): boolean =>
      issuedGeneration === generation
      && terminated === null
      && handles.get(binding.ch) === handle
      && table.binding(binding.ch) !== null;
    handle = Object.freeze({
      ch: binding.ch,
      sid: binding.sid,
      nodeId: binding.nodeId,
      generation: issuedGeneration,
      isCurrent: current,
      state: () => (current() ? (table.binding(binding.ch)?.state ?? 'CLOSED') : 'CLOSED'),
      channel: () => (current() ? table.binding(binding.ch) : null),
    });
    handles.set(binding.ch, handle);
    issuedHandles.add(handle);
    return handle;
  };

  // §7.2: the node acknowledges an applied image; the app opens the gate only
  // after checking the current authority, so only the activation record does.
  const authority: TrunkAuthorityStaging = createTrunkAuthorityStaging({
    activationGate: { assertOpen },
    preservePendingOnRefusal: role === 'app',
  });

  // §7.2/F6/F7: validate a successor begin against explicit monotonic state
  // and the staging peek before resetting anything; only a staged attempt
  // commits the trackers. Phase and deadline are committed by the caller.
  const admitBegin = (
    fields: Record<string, unknown>,
  ): { ok: true; enteringRefresh: boolean } | { ok: false } => {
    const gen = fields.syncGeneration as number;
    if (lastBeginGeneration !== null) {
      if (gen <= lastBeginGeneration) return { ok: false };
    } else if (syncGeneration !== null && gen < syncGeneration) {
      return { ok: false };
    }
    if (!authority.peekBegin(fields).ok) return { ok: false };
    const enteringRefresh = phase === 'ACTIVE';
    if (syncInFlight || enteringRefresh) authority.reset();
    if (!authority.stage(fields).ok) {
      syncInFlight = false;
      return { ok: false };
    }
    syncInFlight = true;
    lastBeginGeneration = gen;
    syncGeneration = gen;
    peerAck = null;
    appliedEmitted = null;
    return { ok: true, enteringRefresh };
  };

  const isCurrentTransport = (transport: TrunkTransport | undefined): boolean =>
    transport === transportToken;

  const currentTransport = (): TrunkTransport => transportToken;

  const clearDeadline = (): void => {
    clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
    deadlineAt = null;
  };

  const clearOutbound = (): void => {
    admitted.length = 0;
    admittedBytes = 0;
    statePageQueued = false;
  };

  // §4.3/I17: receiver configuration is generation-scoped — the node filter,
  // byte ceiling and audit callback installed by attachCatalogue retire
  // together with their receiver, at generation replacement and termination.
  const retireCatalogueReceiver = (): void => {
    catalogueConfiguration.nodeId = undefined;
    catalogueConfiguration.snapshotMaxJcsBytes = undefined;
    catalogueConfiguration.onTruncatedRows = undefined;
    catalogueAttached = false;
  };

  // §2.2/I5: watch, instance binding and propagation are connection-local.
  // Termination and generation replacement retire exactly the same state.
  const resetConnectionLocalState = (): void => {
    watching = false;
    instanceNonce = null;
    instanceStatus.clear();
    propagationFence = null;
    propAcks.clear();
  };

  const terminateNow = (code: string, preAdmission = false, flush = false): void => {
    if (terminated === null) terminated = Object.freeze({ code, preAdmission });
    phase = 'TERMINATED';
    clearDeadline();
    if (!flush) clearOutbound();
    catalogue.discardPending();
    retireCatalogueReceiver();
    syncInFlight = false;
    peerAck = null;
    appliedEmitted = null;
    // §4.2/I3: a terminated generation never sends again, so every ledger of
    // this generation dies with it.
    ledgers.clear();
    // §2.2: termination discards incomplete (and applied) authority staging;
    // the durable revision floor inside staging survives (§7.5).
    authority.reset();
    resetConnectionLocalState();
  };

  const armDeadline = (at: number): void => {
    clearTimeout(deadlineTimer);
    if (deadlineAt === null) return;
    const connected = transportToken;
    const attempt = syncGeneration;
    const timer = setTimeout(() => {
      if (timer !== deadlineTimer || connected !== transportToken || attempt !== syncGeneration) return;
      if (inCommand) {
        armDeadline(at);
        return;
      }
      enterCommand();
      try {
        const sampled = sampleNow();
        if (expiredAt(sampled)) terminateNow('sync-state-invalid');
        else armDeadline(sampled);
      } finally {
        exitCommand();
      }
    }, Math.max(0, deadlineAt - at));
    deadlineTimer = timer;
    timer.unref?.();
  };

  const beginSynchronization = (fields: Record<string, unknown>): void => {
    syncGeneration = fields.syncGeneration as number;
    lastBeginGeneration = null;
    syncInFlight = false;
    peerAck = null;
    appliedEmitted = null;
    // §7.2: the bindNonce carried by ready opens the instance-binding
    // challenge on whichever role receives it.
    instanceNonce = fields.bindNonce as string;
    deadlineAt = sampleNow() + deadlineMs;
    phase = 'INITIAL_SYNC';
    armDeadline(sampleNow());
  };

  const restartDeadline = (enteringRefresh: boolean): void => {
    if (enteringRefresh) {
      phase = 'REFRESHING';
      deadlineAt = sampleNow() + deadlineMs;
    }
    armDeadline(sampleNow());
  };

  const isHello = (fields: Record<string, unknown>): boolean =>
    challenge === null && fields.meshId === attachment.meshId && fields.tenantId === attachment.tenantId;

  const matchesChallenge = (fields: Record<string, unknown>): boolean =>
    challenge !== null && !authenticated
    && fields.nonce === challenge.nonce && fields.endpoint === challenge.endpoint
    && fields.serverTime === challenge.serverTime && fields.meshId === attachment.meshId
    && fields.tenantId === attachment.tenantId && fields.enrolmentRef === attachment.enrolmentRef
    && typeof fields.nodeId === 'string' && authorized.has(fields.nodeId);

  const snapshot = (): TrunkLinkSnapshot => Object.freeze({
    generation,
    role,
    phase,
    attachment,
    authorizedNodes: nodes,
    activationDeadlineAt: deadlineAt,
    syncGeneration,
    authorityActive: authority.activeImage() !== null,
    // abc3: report the staging's internal pending image, not the link's
    // syncInFlight tracker, so termination cleanup is actually observable.
    authorityPending: authority.hasPending(),
    sequences: Object.freeze({
      'node-to-app': sequences['node-to-app'].peek(),
      'app-to-node': sequences['app-to-node'].peek(),
    }),
    termination: terminated,
  });

  const capabilityCurrent = (capability: TrunkLinkCapability): boolean => {
    const token = capabilityTokens.get(capability);
    return token?.transport === transportToken && terminated === null;
  };

  const requireCapability = (capability: TrunkLinkCapability): void => {
    if (!capabilityCurrent(capability)) {
      throw new RangeError('trunk capability belongs to a previous generation (§1.2)');
    }
  };

  const issueCapability: TrunkLinkOwner['issueCapability'] = ({ purpose, direction, transport, channel }) => {
    if (inCommand) throw new RangeError('trunk link command in progress (§3.1)');
    if (typeof purpose !== 'string' || purpose.length === 0) {
      throw new TypeError('trunk capability requires a purpose (§1.2)');
    }
    if (direction !== 'node-to-app' && direction !== 'app-to-node') {
      throw new RangeError(`unknown trunk link direction: ${String(direction)}`);
    }
    if (transport !== undefined && !isCurrentTransport(transport)) {
      throw new RangeError('trunk capability requires the current transport (§1.2)');
    }
    // §4.2: a terminal ledger cannot exist without a current allocation, the
    // catalogue ledger exists only from activation, and ch 0 carries no credit
    // at all (§7.4). Issuance never installs a ledger — the credential binds
    // only to a ledger this generation already holds.
    if (purpose === 'credit-lane' && channel !== undefined) {
      if (creditDirection() === null) {
        throw new RangeError('the app hop grants trunk credit and holds no sender ledger (§7.4)');
      }
      if (ledgerFor(channel) === null) {
        throw new RangeError('trunk credit requires the catalogue ledger installed at activation or a currently allocated terminal channel (§4.2)');
      }
    }
    const issuedAt = generation;
    const capability: TrunkLinkCapability = Object.freeze({
      purpose,
      direction,
      generation: () => issuedAt,
      peek: () => {
        requireCapability(capability);
        return sequences[direction].peek();
      },
      assertOpen: () => (capabilityCurrent(capability) ? assertOpen() : CLOSED()),
      assertActive: () => (capabilityCurrent(capability) ? assertActive() : CLOSED()),
      attachment: () => attachment,
      isNodeAuthorized: (nodeId: string) => capabilityCurrent(capability) && authorized.has(nodeId),
      snapshot: () => {
        requireCapability(capability);
        return snapshot();
      },
    });
    const allocationId = channel === undefined ? undefined : ledgerFor(channel)?.allocationId;
    capabilityTokens.set(capability, {
      transport: transportToken,
      direction,
      purpose,
      ...(channel === undefined ? {} : { channel }),
      ...(allocationId === undefined ? {} : { allocationId }),
    });
    return capability;
  };

  // §1.2/§4.1: a terminal dispatch consumes an owner-issued binding handle and
  // revalidates it, so a retained handle of a closed binding or an obsolete
  // generation never reaches the wire (I13).
  const requireBinding = (
    capability: TrunkLinkCapability,
    handle: TrunkTerminalHandle,
    input: { readonly sid?: string; readonly nodeId?: string; readonly ch?: number },
    requiredDirection: TrunkLinkDirection,
  ): { ok: true; channel: TrunkTerminalChannel } | { ok: false; code: string } => {
    if (!capabilityCurrent(capability) || terminated !== null || !assertOpen().ok) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    // F8: the capability must be bound to the record's own direction, not
    // merely to the local outbound direction of this hop.
    const token = capabilityTokens.get(capability);
    if (token?.direction !== requiredDirection || token.purpose !== 'terminal') {
      return { ok: false, code: 'terminal-unauthorized' };
    }
    if (!issuedHandles.has(handle) || handle.generation !== generation) {
      return { ok: false, code: 'terminal-unauthorized' };
    }
    // §4.1/I13: the handle must still be the registration of its allocation;
    // a reallocated channel holds a different handle object.
    if (handles.get(handle.ch) !== handle) {
      return { ok: false, code: 'terminal-unauthorized' };
    }
    const channel = table.binding(handle.ch);
    if (channel === null) return { ok: false, code: 'terminal-unauthorized' };
    if (input.ch !== undefined && input.ch !== channel.ch) {
      return { ok: false, code: 'terminal-channel-mismatch' };
    }
    if (input.sid !== undefined && input.sid !== channel.sid) {
      return { ok: false, code: 'terminal-unauthorized' };
    }
    if (input.nodeId !== undefined && input.nodeId !== channel.nodeId) {
      return { ok: false, code: 'terminal-node-mismatch' };
    }
    return { ok: true, channel };
  };

  // §7.2: the attachment tuple is authenticated; a request never names its own.
  const sameAttachment = (scope: TrunkAttachmentScope): boolean =>
    scope.meshId === attachment.meshId
    && scope.tenantId === attachment.tenantId
    && scope.enrolmentRef === attachment.enrolmentRef;

  // §4.1: the only allocation entry. The owner authorizes the request, the
  // table records it, and the handle revalidates on every later use.
  const bindTerminalEntry = (
    capability: TrunkLinkCapability,
    request: TrunkLinkTerminalBindRequest,
    resume?: Pick<TrunkLinkTerminalResume, 'generation' | 'incarnation' | 'epoch'>,
  ): TrunkLinkTerminalBind => {
    const token = capabilityTokens.get(capability);
    if (
      !capabilityCurrent(capability) || !assertOpen().ok
      || token?.direction !== directions.outbound || token.purpose !== 'terminal'
    ) return { ok: false, code: 'sync-state-invalid' };
    if (!request?.attachment || !sameAttachment(request.attachment)) {
      return { ok: false, code: 'terminal-cross-attachment' };
    }
    const nodeId = request.nodeId ?? (nodes.length === 1 ? nodes[0] : undefined);
    if (nodeId === undefined) return { ok: false, code: 'terminal-channel-invalid' };
    // §7.2: authorization resolves from the authenticated node set, never from
    // the requested id.
    if (!authorized.has(nodeId)) return { ok: false, code: 'terminal-node-mismatch' };
    if (!isIdentifier(request.sid)) return { ok: false, code: 'terminal-channel-invalid' };
    const mode = request.mode ?? 'open';
    if (mode !== 'open' && mode !== 'resume') return { ok: false, code: 'terminal-channel-invalid' };
    const ch = request.ch ?? TRUNK_TERM_DEFAULT_CHANNEL;
    if (!isTrunkTerminalChannelNumber(ch)) return { ok: false, code: 'terminal-channel-invalid' };
    // §7.5: only a resume carries a recovery pair; an open starts at zero.
    const afterSeq = mode === 'resume' && request.afterSeq !== undefined ? request.afterSeq : 0;
    const receivedSegBytes = mode === 'resume' ? (request.receivedSegBytes ?? 0) : 0;
    if (afterSeq !== null && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
      return { ok: false, code: 'terminal-channel-invalid' };
    }
    if (
      !Number.isInteger(receivedSegBytes)
      || receivedSegBytes < 0
      || receivedSegBytes > TRUNK_TERM_CHUNK_MAX_RAW_BYTES
    ) {
      return { ok: false, code: 'terminal-channel-invalid' };
    }
    // §4.1: one session keeps one binding; another node or channel is a
    // mismatch, never a silent rebind.
    const existing = table.bindingForSid(request.sid);
    if (existing !== null) {
      if (existing.nodeId !== nodeId || existing.ch !== ch) {
        return { ok: false, code: 'terminal-channel-mismatch' };
      }
      if (resume !== undefined) {
        const pending = pendingResumes.get(ch);
        if (
          existing.mode !== 'resume' || existing.state !== 'PENDING' || pending?.capability !== capability
          || pending.generation !== resume.generation || pending.incarnation !== resume.incarnation
          || pending.epoch !== resume.epoch
        ) return { ok: false, code: 'terminal-channel-mismatch' };
      }
    }
    const allocated = table.allocate({
      sid: request.sid,
      nodeId,
      ch,
      mode,
      afterSeq,
      receivedSegBytes,
    });
    if (!allocated.ok) return { ok: false, code: 'terminal-channel-mismatch' };
    // §4.2: the allocation opens its channel's ledger for this generation, so
    // a lane may be wired to it and close destroys it with the binding.
    installLedger(ch);
    if (resume !== undefined) pendingResumes.set(ch, { capability, ...resume });
    return { ok: true, handle: handleFor(allocated.binding), channel: allocated.binding };
  };

  const bindTerminalCommand: TrunkLinkOwner['bindTerminal'] = (capability, request) => {
    if (inCommand) return frozenOutcome({ ok: false, code: 'sync-state-invalid' });
    enterCommand();
    try {
      return frozenOutcome(bindTerminalEntry(capability, request));
    } finally {
      exitCommand();
    }
  };

  // §7.2: one authoritative instance status per connection. The active
  // authority image outranks every connection-local outcome, and no binding
  // outcome ever downgrades a revocation — binding, propagation and the
  // owner read all consult this single effective state.
  const effectiveInstanceStatus = (instanceId: string): TrunkInstanceStatus | null => {
    if (authority.isInstanceRevoked(instanceId)) return 'revoked';
    return instanceStatus.get(instanceId) ?? null;
  };

  const recordInstanceStatus = (instanceId: string, status: TrunkInstanceStatus): void => {
    if (status !== 'revoked' && effectiveInstanceStatus(instanceId) === 'revoked') return;
    instanceStatus.set(instanceId, status);
  };

  // §7.2 Clause 4: a bind is answered from the enrolled key alone. The
  // asserted key never authorizes itself, the signed tuple is the link tuple
  // authenticated at handshake (a bind that cannot name exactly one authorized
  // node is unverifiable), and the challenge nonce is single-use per link:
  // it is rotated on every outcome, accepted or refused.
  const instanceBindOutcome = (
    fields: Record<string, unknown>,
  ): { readonly status: 'live' | 'refused'; readonly reason: string; readonly nonce: string } => {
    const challengeNonce = instanceNonce;
    // §7.2/NEW-2: the next challenge is only generated here; the owner
    // commits it together with the admitted instance.bound, after bound.ok,
    // so no reader can observe a rotation whose record never crossed.
    const nonce = randomBytes(16).toString('base64url');
    const instanceId = fields.instanceId as string;
    // REBUILD-E decision 5: a bind whose link tuple cannot name exactly one
    // authorized node is a signature failure, never an unknown instance.
    if (nodes.length !== 1) return { status: 'refused', reason: 'bad-signature', nonce };
    const enrolled = instanceKeyOf?.(instanceId) ?? null;
    if (enrolled === null) return { status: 'refused', reason: 'unknown-instance', nonce };
    // A valid signature alone never re-admits an instance the authoritative
    // revocation image (or this connection) revoked.
    if (effectiveInstanceStatus(instanceId) === 'revoked') {
      return { status: 'refused', reason: 'instance-revoked', nonce };
    }
    // Only the reason vocabulary of instance.bound exists: a bind that does
    // not prove possession of the enrolled key for the current nonce is a
    // signature failure, whether the key or the challenge is stale.
    if (challengeNonce === null || fields.bindNonce !== challengeNonce) {
      return { status: 'refused', reason: 'bad-signature', nonce };
    }
    const proven = verifyTrunkInstanceBind(fields, {
      meshId: attachment.meshId,
      endpoint: typeof challenge?.endpoint === 'string' ? challenge.endpoint : '',
      tenantId: attachment.tenantId,
      enrolmentRef: attachment.enrolmentRef,
      nodeId: nodes[0] as string,
    }, enrolled);
    return proven
      ? { status: 'live', reason: '', nonce }
      : { status: 'refused', reason: 'bad-signature', nonce };
  };

  // §7.2: a push is authorized by the destination grant of the active image
  // and refused by an instance the image (or this connection) revoked. An
  // image that is only being refreshed validates nothing.
  const propagationDecision = (
    fields: Record<string, unknown>,
  ): { readonly status: 'accepted' | 'refused'; readonly reason: string } => {
    const image = authority.activeImage();
    if (image === null) return { status: 'refused', reason: 'propagation-unvalidated' };
    const instanceId = fields.instanceId;
    if (typeof instanceId === 'string' && effectiveInstanceStatus(instanceId) === 'revoked') {
      return { status: 'refused', reason: 'instance-revoked' };
    }
    const allowed = image.grants.some((grant) => grant.fromMeshId === fields.fromMeshId
      && grant.fromTenantId === fields.fromTenantId
      && grant.resourceKinds.includes(fields.resourceKind as string));
    return allowed
      ? { status: 'accepted', reason: '' }
      : { status: 'refused', reason: 'propagation-not-allowed' };
  };

  const dispatchInboundInner = (transport: TrunkTransport, record: unknown): TrunkInboundResult => {
    // 1. Currentness: a stale transport callback is ignored and observes nothing.
    if (terminated !== null) {
      return {
        ok: false,
        code: 'link-terminated',
        observed: false,
        terminated: true,
        preAdmission: terminated.preAdmission,
      };
    }
    if (!isCurrentTransport(transport)) {
      return {
        ok: false, code: 'stale-transport', observed: false, terminated: false, preAdmission: false,
      };
    }
    // §3.2: envelope admission first — only a trustworthy envelope may
    // consume its sequence slot; domain validation runs after observation.
    const envelope = validateTrunkEnvelope(record);
    if (!envelope.ok) {
      terminateNow(envelope.code, true);
      return {
        ok: false, code: envelope.code, observed: false, terminated: true, preAdmission: true,
      };
    }
    const type = (record as Record<string, unknown>).t as string;
    // 2–3. Lifecycle and authorization verdicts are computed first and never
    // return early: a complete current record always reaches observation.
    // §2.1: an expired activation or refresh deadline closes the link, and the
    // matrix refuses a record that the current role or phase does not admit.
    const matrix: TrunkRecordVerdict = trunkInboundVerdict(type, role, phase);
    let verdict: 'expired' | 'not-permitted' | null = null;
    if (expired()) verdict = 'expired';
    else if (!matrix.ok) verdict = 'not-permitted';

    // 4. Sequence observation, exactly once.
    const s = (record as Record<string, unknown>).s;
    const observed = typeof s === 'number' && sequences[directions.inbound].observe(s);
    if (!observed) {
      terminateNow('link-sequence');
      return {
        ok: false, code: 'link-sequence', observed: false, terminated: true, preAdmission: false,
      };
    }
    if (verdict === 'expired') {
      terminateNow('sync-state-invalid');
      return {
        ok: false, code: 'sync-state-invalid', observed: true, terminated: true, preAdmission: false,
      };
    }
    if (verdict === 'not-permitted') {
      if (phase !== 'ACTIVE' && phase !== 'REFRESHING') {
        // §7.2: the gate is closed, so the record is observed then the link
        // terminates rather than leaving a violated sequence behind.
        terminateNow('sync-state-invalid');
        return {
          ok: false, code: 'sync-state-invalid', observed: true, terminated: true, preAdmission: false,
        };
      }
      return {
        ok: false, code: 'record-not-admitted', observed: true, terminated: false, preAdmission: false,
      };
    }

    const refusal = (code: string): TrunkInboundRefusal => {
      terminateNow(code);
      return {
        ok: false, code, observed: true, terminated: true, preAdmission: false,
      };
    };
    // 5. Domain validation: the slot is already consumed exactly once, so
    // an invalid payload terminates as an admitted refusal, never silently.
    let fields: Record<string, unknown>;
    try {
      const schema = validateTrunkRecord(record);
      if (!schema.ok) return refusal(schema.code);
      fields = freezeAdmittedRecord(record as Record<string, unknown>);
    } catch {
      return refusal('trunk_payload_invalid');
    }
    const schema = validateTrunkRecord(fields);
    if (!schema.ok) return refusal(schema.code);
    if (fields.t !== type || fields.s !== s) return refusal('trunk_payload_invalid');
    // 6. Commit: the phase transitions of §2.2, with the authority image
    // staged inside the same aggregate.
    if (type === 'hello') {
      if (!isHello(fields)) return refusal('sync-state-invalid');
      challenge = fields;
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'auth') {
      let proof: TrunkVerifyAuthResult | undefined;
      try {
        proof = verifyAuth?.(fields);
      } catch {
        return refusal('auth-bad-signature');
      }
      if (proof?.ok !== true) return refusal(proof?.code ?? 'auth-bad-signature');
      if (!matchesChallenge(fields)) return refusal('auth-bad-challenge');
      bindNonce = proof.bindNonce;
      // §7.2: the bindNonce issued in ready opens the instance-binding
      // challenge of this connection; every instance.bound rotates it.
      instanceNonce = proof.bindNonce;
      authenticated = true;
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'ready') {
      // F4: readiness is bound to a completed handshake and to this
      // connection generation; an uncorrelated ready terminates the link.
      if (!authenticated || fields.linkGeneration !== generation) {
        return refusal('sync-state-invalid');
      }
      beginSynchronization(fields);
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (isClosure(type)) {
      // §7.5: closure on the current transport ends this generation.
      return refusal(type);
    }
    if (type === 'enrol.lifecycle') {
      if (fields.kind === 'hard-expired') return refusal('hard-expired');
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'err' && fields.code === 'enrolment-refresh-expired') {
      return refusal('enrolment-refresh-expired');
    }
    if (type === 'state.begin') {
      const admitted = admitBegin(fields);
      if (!admitted.ok) return refusal('sync-state-invalid');
      restartDeadline(admitted.enteringRefresh);
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'state.part' || type === 'state.end') {
      if (!syncInFlight || fields.syncGeneration !== lastBeginGeneration) {
        syncInFlight = false;
        return refusal('sync-state-invalid');
      }
      if (!authority.stage(fields).ok) {
        syncInFlight = false;
        return refusal('sync-state-invalid');
      }
      const emitted: Record<string, unknown>[] = [];
      if (type === 'state.end') {
        syncInFlight = false;
        const applied = authority.activeImage();
        if (applied === null) return refusal('sync-state-invalid');
        syncGeneration = applied.syncGeneration;
        if (role === 'node') {
          // §3.3: the generated acknowledgement is admitted outbound like
          // every other record — never allocated around the dispatcher.
          const ack = admitOutbound({
            v: 1,
            t: 'state.applied',
            ch: 0,
            syncGeneration: applied.syncGeneration,
            stateRevision: applied.stateRevision,
            imageSha256: applied.imageSha256,
          });
          if (!ack.ok) return refusal('sync-state-invalid');
          appliedEmitted = tupleOf(applied);
          emitted.push(ack.record);
        }
      }
      return { ok: true, observed: true, emitted: Object.freeze(emitted) };
    }
    if (type === 'state.active') {
      const applied = authority.activeImage();
      if (applied === null || appliedEmitted === null) return refusal('sync-state-invalid');
      if (!matchesTuple(fields, appliedEmitted) || !matchesTuple(fields, applied)) {
        return refusal('sync-state-invalid');
      }
      phase = 'ACTIVE';
      // §4.2/§7.4: the catalogue channel is pre-allocated for this generation
      // as it becomes active; no ledger outlives the generation it belonged to.
      installLedger(1);
      // §7.2: activation of an image at or beyond the grant's revision lifts
      // the propagation fence — only a complete newer authority may.
      if (propagationFence !== null && applied.stateRevision >= propagationFence) propagationFence = null;
      clearDeadline();
      peerAck = null;
      appliedEmitted = null;
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'state.applied') {
      // §7.2: the acknowledgement validates the staged image on the app hop
      // and arms outbound state.active; it never activates by itself (F3).
      const applied = authority.activeImage();
      if (
        phase === 'ACTIVE'
        || applied === null
        || peerAck !== null
        || !matchesTuple(fields, applied)
      ) {
        return refusal('sync-state-invalid');
      }
      peerAck = tupleOf(applied);
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'watch.start' || type === 'watch.stop') {
      // §7.2: the subscription is connection-local owner state — the record is
      // the whole exchange, so there is no reply.
      watching = type === 'watch.start';
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'instance.bind') {
      // §7.2: the app answers every bind with exactly one instance.bound and
      // rotates the nonce. A refused bind is an instance outcome, not a link
      // teardown: the connection stays usable for the next instance.
      const outcome = instanceBindOutcome(fields);
      const bound = admitOutbound({
        v: 1,
        t: 'instance.bound',
        ch: 0,
        instanceId: fields.instanceId as string,
        status: outcome.status,
        reason: outcome.reason,
        bindNonce: outcome.nonce,
      });
      if (!bound.ok) return refusal('sync-state-invalid');
      // NEW-2: the rotation commits with the admitted record, atomically.
      instanceNonce = outcome.nonce;
      recordInstanceStatus(fields.instanceId as string, outcome.status);
      return { ok: true, observed: true, emitted: Object.freeze([bound.record]) };
    }
    if (type === 'instance.bound') {
      // §7.2: the binding outcome of this connection, recorded node-side,
      // together with its replacement challenge for the next bind.
      recordInstanceStatus(fields.instanceId as string, fields.status === 'live' ? 'live' : 'refused');
      instanceNonce = fields.bindNonce as string;
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'instance.revoked') {
      // §7.2: revocation is durable on the app side; the node records it and
      // refuses that instance's next act instead of closing the link.
      recordInstanceStatus(fields.instanceId as string, 'revoked');
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'prop.grant') {
      // §7.2: a grant fences propagation for this attachment until a complete
      // image at or beyond its stateRevision is active again. The fence is
      // monotonic: a regressive grant never lowers the outstanding maximum.
      const revision = fields.stateRevision as number;
      propagationFence = propagationFence === null ? revision : Math.max(propagationFence, revision);
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (type === 'prop.push') {
      // §7.2: every push is answered with exactly one prop.ack on this link.
      const decision = propagationDecision(fields);
      const ack = admitOutbound({
        v: 1,
        t: 'prop.ack',
        ch: 0,
        xferId: fields.xferId as string,
        status: decision.status,
        reason: decision.reason,
      });
      if (!ack.ok) return refusal('sync-state-invalid');
      return { ok: true, observed: true, emitted: Object.freeze([ack.record]) };
    }
    if (type === 'prop.ack') {
      // §7.2: the app's single answer to a push, keyed by its transfer id.
      propAcks.set(fields.xferId as string, Object.freeze({
        status: fields.status as string,
        reason: fields.reason as string,
      }));
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (isCatalogueRecord(type)) {
      // §7.2/I18: staging only ever runs for a node this attachment authorizes.
      if (!authorized.has(fields.nodeId as string)) return refusal('catalogue-node-mismatch');
      const staged = catalogue.stageAdmitted(fields);
      if (!staged.ok) return refusal(staged.code);
      return { ok: true, observed: true, emitted: NO_RECORDS };
    }
    if (!isTrunkLifecycleRecord(type)) {
      // §3.1: the link owns the slot, the family owner owns the record. Until
      // that owner is wired the record is refused, never silently applied.
      return {
        ok: false, code: 'record-not-admitted', observed: true, terminated: false, preAdmission: false,
      };
    }
    return { ok: true, observed: true, emitted: NO_RECORDS };
  };

  const dispatchInbound: TrunkLinkOwner['dispatchInbound'] = (transport, record) => {
    if (inCommand) {
      return frozenOutcome({
        ok: false, code: 'reentrant-command', observed: false, terminated: false, preAdmission: false,
      });
    }
    enterCommand();
    try {
      return frozenOutcome(dispatchInboundInner(transport, record));
    } finally {
      exitCommand();
    }
  };

  type PreparedOutbound = { ok: true; record: Record<string, unknown>; bytes: number } | { ok: false; code: string };

  const checkActivation = (fields: Record<string, unknown>): string | null => {
    const applied = authority.activeImage();
    if (applied === null || peerAck === null || !matchesTuple(fields, applied) || !matchesTuple(fields, peerAck)) {
      return 'sync-state-invalid';
    }
    try {
      return currentAuthorityRevision?.() === applied.stateRevision ? null : 'authority-revision-changed';
    } catch {
      return 'authority-revision-unavailable';
    }
  };

  const prepareOutbound = (
    candidate: unknown,
    s = sequences[directions.outbound].peek(),
    precedingBytes = 0,
    purpose?: string,
  ): PreparedOutbound => {
    if (terminated !== null) return { ok: false, code: 'link-terminated' };
    if (expiredAt(sampleNow())) {
      terminateNow('sync-state-invalid');
      return { ok: false, code: 'sync-state-invalid' };
    }
    try {
      const prospective: Record<string, unknown> = { ...(candidate as Record<string, unknown>), s };
      if (typeof prospective.t !== 'string' || !trunkOutboundVerdict(prospective.t, role, phase).ok) {
        return { ok: false, code: 'sync-state-invalid' };
      }
      if (prospective.t === 'state.active') {
        if (purpose !== 'lifecycle') return { ok: false, code: 'sync-state-invalid' };
        const refusal = checkActivation(prospective);
        if (refusal !== null) return { ok: false, code: refusal };
      }
      const initialSchema = validateTrunkRecord(prospective);
      if (!initialSchema.ok) return { ok: false, code: initialSchema.code };
      const fields = freezeAdmittedRecord(prospective);
      const type = fields.t;
      if (
        typeof type !== 'string' || type !== prospective.t || fields.s !== s
        || !trunkOutboundVerdict(type, role, phase).ok
      ) return { ok: false, code: 'sync-state-invalid' };
      const schema = validateTrunkRecord(fields);
      if (!schema.ok) return { ok: false, code: schema.code };
      const bytes = trunkRecordJcsBytes(fields).byteLength;
      if (admittedBytes + precedingBytes + bytes > MAX_OUTBOUND_BYTES || (type === 'state.part' && statePageQueued)) {
        return { ok: false, code: 'outbound-queue-full' };
      }
      return { ok: true, record: fields, bytes };
    } catch {
      return { ok: false, code: 'trunk_payload_invalid' };
    }
  };

  const commitOutbound = (
    { record, bytes }: Extract<PreparedOutbound, { ok: true }>,
  ): Extract<TrunkOutboundResult, { ok: true }> => {
    const s = sequences[directions.outbound].next();
    admitted.push(record);
    admittedBytes += bytes;
    if (record.t === 'state.part') statePageQueued = true;
    return { ok: true, record, s };
  };

  // §3.3/§4.2: the credit ledger belongs to the owner. A credit-lane
  // submission is authorized against the channel's ledger, stamped with that
  // ledger's own ordinal, previewed against its window and then committed
  // together with the `s` allocation and the queue admission — so the ledger
  // charges exactly the records that crossed and nothing on a refusal.
  const admitCreditOutbound = (
    token: { readonly purpose: string; readonly channel?: number; readonly allocationId?: number },
    candidate: unknown,
  ): TrunkOutboundResult => {
    const ch = token.channel;
    if (ch === undefined) return { ok: false, code: 'credit-unallocated' };
    const ledger = ledgerFor(ch);
    // §4.2/I14: the capability belongs to one allocation of this channel; a
    // capability of a closed allocation is refused against its replacement.
    if (ledger === null || token.allocationId === undefined || token.allocationId !== ledger.allocationId) {
      return { ok: false, code: 'credit-unallocated' };
    }
    let candidateRecord: Record<string, unknown>;
    try {
      candidateRecord = { ...(candidate as Record<string, unknown>) };
    } catch {
      return { ok: false, code: 'trunk_payload_invalid' };
    }
    // The ledger owns both sequence units: a caller never names its own.
    delete candidateRecord.s;
    delete candidateRecord.catSeq;
    if (candidateRecord.ch !== ch) return { ok: false, code: 'credit-channel-mismatch' };
    if (ch === 1) {
      if (!isCatalogueRecord(candidateRecord.t)) return { ok: false, code: 'credit-channel-mismatch' };
      // §7.2: catSeq starts at 1 and advances by exactly one per record.
      candidateRecord.catSeq = ledger.window.nextSequence();
      if (!authorized.has(candidateRecord.nodeId as string)) {
        return { ok: false, code: 'credit-node-mismatch' };
      }
    } else {
      // §7.4 rule 2(a): the credited terminal channel carries output only, on
      // the binding this generation allocated and confirmed.
      if (candidateRecord.t !== 'term.out') return { ok: false, code: 'credit-channel-mismatch' };
      const binding = table.binding(ch);
      if (
        binding === null || binding.state !== 'OPEN'
        || binding.sid !== candidateRecord.sid || binding.incarnation !== candidateRecord.incarnation
      ) return { ok: false, code: 'terminal-unauthorized' };
    }
    const prepared = prepareOutbound(candidateRecord);
    if (!prepared.ok) return frozenOutcome(prepared);
    // §7.4: the accounting identity is the record's node on ch = 1 and the
    // binding's node on ch >= 2 — never the caller's claim.
    const accountingNodeId = ch === 1
      ? (prepared.record.nodeId as string)
      : (table.binding(ch)?.nodeId as string);
    const bytes = ch >= 2 && typeof prepared.record.dataB64 === 'string'
      ? Buffer.from(prepared.record.dataB64 as string, 'base64').byteLength
      : prepared.bytes;
    const quoted = ledger.window.previewSend(accountingNodeId, bytes);
    if (!quoted.ok) {
      if (quoted.reason === 'credit_exhausted') return { ok: false, code: 'credit-exhausted' };
      return {
        ok: false,
        code: quoted.reason === 'record_oversize' ? 'credit-record-oversize' : 'credit-node-mismatch',
      };
    }
    const committed = commitOutbound(prepared);
    const sent = ledger.window.send(accountingNodeId, bytes);
    if (!sent.ok || sent.seq !== quoted.seq || sent.cumulativeBytes !== quoted.cumulativeBytes) {
      throw new RangeError('trunk credit commit diverged from its preview (§7.4)');
    }
    return {
      ...committed,
      credit: Object.freeze({ ch, ordinal: sent.seq, cumulativeBytes: sent.cumulativeBytes }),
    };
  };

  // Only the owner can generate state.applied. External capabilities authorize
  // either link lifecycle records or data on one ledger-backed credit channel.
  const admitOutbound = (
    candidate: unknown,
    token?: { readonly purpose: string; readonly channel?: number; readonly allocationId?: number },
  ): TrunkOutboundResult => {
    if (token?.purpose === 'credit-lane') return admitCreditOutbound(token, candidate);
    if (token?.purpose === 'propagation') {
      // §7.2: a fenced attachment sends nothing, and a push that names a
      // revoked instance is refused before any `s` or ledger slot is charged.
      if (propagationFence !== null) return { ok: false, code: 'propagation-fenced' };
      const proposed = prepareOutbound(candidate);
      if (!proposed.ok) return frozenOutcome(proposed);
      if (proposed.record.t !== 'prop.push') return { ok: false, code: 'sync-state-invalid' };
      const instanceId = proposed.record.instanceId;
      if (typeof instanceId === 'string' && effectiveInstanceStatus(instanceId) === 'revoked') {
        return { ok: false, code: 'instance-revoked' };
      }
      return commitOutbound(proposed);
    }
    const prepared = prepareOutbound(candidate, undefined, 0, token?.purpose);
    if (!prepared.ok) return frozenOutcome(prepared);
    const fields = prepared.record;
    const type = fields.t as string;
    if (
      token !== undefined
      && !(token.purpose === 'lifecycle' && isTrunkLifecycleRecord(type) && type !== 'state.applied')
    ) return { ok: false, code: 'sync-state-invalid' };

    if (type === 'hello') {
      if (!isHello(fields)) return { ok: false, code: 'sync-state-invalid' };
      challenge = fields;
    } else if (type === 'auth') {
      if (!matchesChallenge(fields)) return { ok: false, code: 'sync-state-invalid' };
      authenticated = true;
    } else if (type === 'ready') {
      if (!authenticated || fields.linkGeneration !== generation || fields.bindNonce !== bindNonce) {
        return { ok: false, code: 'sync-state-invalid' };
      }
      beginSynchronization(fields);
    } else if (type === 'state.begin') {
      const beginning = admitBegin(fields);
      if (!beginning.ok) return { ok: false, code: 'sync-state-invalid' };
      restartDeadline(beginning.enteringRefresh);
    } else if (type === 'state.part' || type === 'state.end') {
      if (!syncInFlight || fields.syncGeneration !== lastBeginGeneration || !authority.stage(fields).ok) {
        return { ok: false, code: 'sync-state-invalid' };
      }
      if (type === 'state.end') syncInFlight = false;
    } else if (type === 'state.active') {
      phase = 'ACTIVE';
      // §7.4 rule 2: only the app admits state.active, and the app hop grants
      // the node's window — it keeps no sender ledger to pre-allocate.
      clearDeadline();
      peerAck = null;
      appliedEmitted = null;
    }
    const emitted = commitOutbound(prepared);
    if (isClosure(type)) terminateNow(type, false, true);
    if (type === 'enrol.lifecycle' && fields.kind === 'hard-expired') terminateNow('hard-expired', false, true);
    if (type === 'err' && fields.code === 'enrolment-refresh-expired') {
      terminateNow('enrolment-refresh-expired', false, true);
    }
    return emitted;
  };

  const dispatchOutbound: TrunkLinkOwner['dispatchOutbound'] = (capability, candidate) => {
    if (inCommand) return frozenOutcome({ ok: false, code: 'reentrant-command' });
    const token = capabilityTokens.get(capability);
    if (!capabilityCurrent(capability) || token?.direction !== directions.outbound) {
      return frozenOutcome({ ok: false, code: 'sync-state-invalid' });
    }
    enterCommand();
    try {
      return frozenOutcome(admitOutbound(candidate, token));
    } finally {
      exitCommand();
    }
  };

  const translateResumeInner = (
    capability: TrunkLinkCapability,
    input: TrunkLinkTerminalResume,
  ): TrunkLinkTerminalTranslation => {
    // §7.2: `resume` is browser→app, so only the app translates it, app→node.
    if (role !== 'app') return frozenOutcome({ ok: false, code: 'terminal-unauthorized' });
    const token = capabilityTokens.get(capability);
    if (token?.direction !== 'app-to-node' || token.purpose !== 'terminal') {
      return { ok: false, code: 'terminal-unauthorized' };
    }
    if (!capabilityCurrent(capability) || terminated !== null || !assertOpen().ok) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    if (!isIdentifier(input?.sid) || !isIdentifier(input.nodeId)) {
      return { ok: false, code: 'terminal-channel-invalid' };
    }
    if (!authorized.has(input.nodeId)) return { ok: false, code: 'terminal-node-mismatch' };
    const ch = input.ch ?? TRUNK_TERM_DEFAULT_CHANNEL;
    if (!isTrunkTerminalChannelNumber(ch)) return { ok: false, code: 'terminal-channel-invalid' };
    // §3.3: both prospective records are validated before any `s` is consumed.
    const prospective = capability.peek();
    const open = buildTrunkTermOpen(
      {
        sid: input.sid,
        mode: input.mode,
        afterSeq: input.afterSeq,
        receivedSegBytes: input.receivedSegBytes,
        cols: input.cols,
        rows: input.rows,
      },
      prospective,
      { assertOpen },
      ch,
    );
    if (!open.ok) return frozenOutcome(open);
    const sync = input.epoch === null
      ? null
      : buildTrunkTermInSync(
        {
          sid: input.sid,
          generation: input.generation,
          incarnation: input.incarnation,
          epoch: input.epoch,
          lastAckedInSeq: input.lastAckedInSeq,
        },
        prospective + 1,
        { assertOpen },
        ch,
      );
    if (sync !== null && !sync.ok) return frozenOutcome(sync);
    const browserResume = validateTrunkRecord({
      v: 1, t: 'resume', ch, s: 0, sid: input.sid, nodeId: input.nodeId,
      afterSeq: input.afterSeq, receivedSegBytes: input.receivedSegBytes,
      generation: input.generation, incarnation: input.incarnation,
      epoch: input.epoch, lastAckedInSeq: input.lastAckedInSeq,
    });
    if (!browserResume.ok) return { ok: false, code: browserResume.code };
    const first = prepareOutbound(stripSequence(open.record));
    if (!first.ok) return first;
    const second = sync === null ? null : prepareOutbound(stripSequence(sync.record), prospective + 1, first.bytes);
    if (second !== null && !second.ok) return second;
    // §4.1: the resume creates a new connection-local binding from the
    // authorized recovery pair — it never resurrects the previous one.
    const allocated = bindTerminalEntry(capability, {
      attachment,
      sid: input.sid,
      nodeId: input.nodeId,
      ch,
      mode: 'resume',
      afterSeq: input.afterSeq,
      receivedSegBytes: input.receivedSegBytes,
    }, { generation: input.generation, incarnation: input.incarnation, epoch: input.epoch });
    if (!allocated.ok) return frozenOutcome(allocated);
    const records = [commitOutbound(first).record];
    if (second !== null) records.push(commitOutbound(second).record);
    return {
      ok: true,
      handle: allocated.handle,
      channel: allocated.channel,
      records: Object.freeze(records),
    };
  };

  const owner: TrunkLinkOwner = {
    operations: () => operations,
    attachment: () => attachment,
    authorizedNodes: () => nodes,
    isNodeAuthorized: (nodeId) => authorized.has(nodeId),
    generation: () => generation,
    role: () => role,
    phase: () => phase,
    syncGeneration: () => syncGeneration,
    deadlineAt: () => deadlineAt,
    snapshot,
    transport: currentTransport,
    lifecycleToken: () => lifecycleTokenCurrent,
    beginGeneration(nextGeneration, lifecycleToken) {
      if (inCommand) throw new RangeError('trunk link command in progress (§3.1)');
      if (lifecycleToken !== lifecycleTokenCurrent) {
        throw new RangeError('trunk lifecycle token is stale (§1.2)');
      }
      if (!Number.isSafeInteger(nextGeneration) || nextGeneration <= generation) {
        throw new RangeError('trunk link generation only ever moves forward (§7.5)');
      }
      // §7.5 / I2 / I5: one transition replaces every connection-local
      // component exactly once, before any surface can observe a mix.
      generation = nextGeneration;
      transportToken = Object.freeze({
        id: randomBytes(16).toString('base64url'),
        generation,
      });
      lifecycleTokenCurrent = Object.freeze({ generation });
      phase = 'HANDSHAKING';
      clearDeadline();
      syncGeneration = null;
      terminated = null;
      challenge = null;
      authenticated = false;
      bindNonce = null;
      lastBeginGeneration = null;
      syncInFlight = false;
      peerAck = null;
      appliedEmitted = null;
      clearOutbound();
      // §4.3/I17: the replacement generation restarts the catalogue sequence
      // space and discards an interrupted snapshot; retained slices become
      // stale history. The receiver surface of the previous generation is
      // gone (its transport is stale), so a new one may attach.
      catalogue.retire();
      retireCatalogueReceiver();
      resetConnectionLocalState();
      sequences['node-to-app'].reset(nextGeneration);
      sequences['app-to-node'].reset(nextGeneration);
      authority.reset();
      table = createTrunkTerminalTable(generation);
      handles.clear();
      pendingResumes.clear();
      // §4.2: a generation replacement destroys every ledger of the previous
      // generation; the catalogue one is pre-allocated only once this
      // generation becomes active, never by the transition itself.
      ledgers.clear();
      return currentTransport();
    },
    issueCapability,
    bindTerminal: bindTerminalCommand,
    binding: (ch) => (assertOpen().ok ? table.binding(ch) : null),
    bindingForSid: (sid) => (assertOpen().ok ? table.bindingForSid(sid) : null),
    openTerminal(capability, handle, input) {
      if (inCommand) return frozenOutcome({ ok: false, code: 'sync-state-invalid' });
      enterCommand();
      try {
        // §7.2: term.opened is node→app; the app role never emits it.
        if (role !== 'node') return frozenOutcome({ ok: false, code: 'terminal-unauthorized' });
        const bound = requireBinding(capability, handle, input, 'node-to-app');
        if (!bound.ok) return frozenOutcome(bound);
        // §3.3/§4.1: the prospective record is validated first, so a refused
        // confirmation consumes neither `s` nor the binding's state. The
        // capability only peeks — admission allocates (F8).
        const built = buildTrunkTermOpened(
          {
            sid: bound.channel.sid,
            generation: input.generation,
            incarnation: input.incarnation,
            status: input.status,
            latestSeq: input.latestSeq,
            gap: input.gap,
            modePrefix: input.modePrefix,
            controllerEpoch: input.controllerEpoch,
            holderKind: input.holderKind,
            size: input.size,
          },
          capability.peek(),
          { assertOpen },
          bound.channel.ch,
        );
        if (!built.ok) return frozenOutcome(built);
        const prepared = prepareOutbound(stripSequence(built.record));
        if (!prepared.ok) return frozenOutcome(prepared);
        // §7.2: term.opened confirms the pending allocation — it never allocates.
        const confirmed = table.confirm({
          ch: bound.channel.ch,
          sid: bound.channel.sid,
          nodeId: bound.channel.nodeId,
          hostGeneration: prepared.record.generation as number,
          incarnation: prepared.record.incarnation as number,
        });
        if (!confirmed.ok) {
          return frozenOutcome({
            ok: false,
            code: confirmed.reason === 'unallocated' ? 'terminal-unauthorized' : 'terminal-channel-mismatch',
          });
        }
        const admitted = commitOutbound(prepared);
        return frozenOutcome({ ok: true, record: admitted.record, channel: confirmed.binding });
      } finally {
        exitCommand();
      }
    },
    reopenTerminal(capability, handle, input) {
      if (inCommand) return frozenOutcome({ ok: false, code: 'sync-state-invalid' });
      enterCommand();
      try {
        // §7.2/§7.5: the trunk re-open travels app→node, so the node role never
        // emits it; `resume` stays browser→app and is never emitted here.
        if (role !== 'app') return frozenOutcome({ ok: false, code: 'terminal-unauthorized' });
        const bound = requireBinding(capability, handle, input, 'app-to-node');
        if (!bound.ok) return frozenOutcome(bound);
        const built = buildTrunkTermOpen(
          {
            sid: bound.channel.sid,
            mode: input.mode,
            afterSeq: input.afterSeq,
            receivedSegBytes: input.receivedSegBytes,
            cols: input.cols,
            rows: input.rows,
          },
          capability.peek(),
          { assertOpen },
          bound.channel.ch,
        );
        if (!built.ok) return frozenOutcome(built);
        const prepared = prepareOutbound(stripSequence(built.record));
        if (!prepared.ok) return frozenOutcome(prepared);
        const channel = table.updateRecovery(
          bound.channel.ch, prepared.record.afterSeq as number | null, prepared.record.receivedSegBytes as number,
        );
        return frozenOutcome({ ok: true, record: commitOutbound(prepared).record, channel });
      } finally {
        exitCommand();
      }
    },
    translateResume(capability, input) {
      if (inCommand) return frozenOutcome({ ok: false, code: 'sync-state-invalid' });
      enterCommand();
      try {
        return frozenOutcome(translateResumeInner(capability, input));
      } finally {
        exitCommand();
      }
    },
    closeTerminal(capability, handle, input = {}) {
      if (inCommand) return frozenOutcome({ ok: false, code: 'sync-state-invalid' });
      enterCommand();
      try {
        const bound = requireBinding(capability, handle, input, directions.outbound);
        if (!bound.ok) return frozenOutcome(bound);
        // §4.2: closing the binding destroys its ledger, and the channel is
        // unallocated again — a retained handle can never revive it (I13).
        if (!table.close(bound.channel.ch)) return frozenOutcome({ ok: false, code: 'terminal-unauthorized' });
        handles.delete(bound.channel.ch);
        pendingResumes.delete(bound.channel.ch);
        ledgers.delete(ledgerKey(bound.channel.ch, directions.outbound));
        return frozenOutcome({ ok: true, ch: bound.channel.ch, sid: bound.channel.sid });
      } finally {
        exitCommand();
      }
    },
    creditLedger(ch, direction) {
      const ledger = ledgers.get(ledgerKey(ch, direction));
      if (ledger === undefined) return null;
      const state = ledger.window.creditState();
      return Object.freeze({
        ch: ledger.ch,
        direction: ledger.direction,
        generation,
        allocationId: ledger.allocationId,
        nextOrdinal: ledger.window.nextSequence(),
        cumulativeRecords: ledger.window.cumulativeRecords(),
        cumulativeBytes: ledger.window.cumulativeBytes(),
        ...state,
      });
    },
    applyCredit(capability, grant) {
      if (inCommand) return 'relay_frame_conflict';
      const token = capabilityTokens.get(capability);
      if (!capabilityCurrent(capability) || token?.purpose !== 'credit-lane' || token.channel === undefined) {
        return 'relay_frame_conflict';
      }
      const ledger = ledgerFor(token.channel);
      // §4.2/I14: a grant admitted through a capability of a closed allocation
      // never reaches the replacement ledger of the same channel id.
      if (
        ledger === null
        || token.allocationId === undefined
        || token.allocationId !== ledger.allocationId
        || !assertOpen().ok
      ) return 'relay_frame_conflict';
      // §7.4/I14: the grant belongs to exactly this ledger — its hop, its
      // channel, its credited data direction and this connection generation.
      // The submitted hop identity is validated as-is, never overwritten.
      if (
        grant?.ch !== ledger.ch
        || grant.hopId !== ledger.hopId
        || grant.direction !== ledger.direction
        || grant.linkGeneration !== generation
      ) return 'relay_frame_conflict';
      enterCommand();
      try {
        return ledger.window.applyCredit({
          hopId: grant.hopId,
          direction: ledger.direction,
          ch: ledger.ch,
          linkGeneration: generation,
          creditRevision: grant.creditRevision,
          receivedThroughSeq: grant.receivedThroughSeq,
          receivedThroughBytes: grant.receivedThroughBytes,
          sendLimitSeq: grant.sendLimitSeq,
          sendLimitBytes: grant.sendLimitBytes,
        });
      } finally {
        exitCommand();
      }
    },
    assertActive,
    dispatchInbound,
    dispatchOutbound,
    attachCatalogue(configuration) {
      if (inCommand || catalogueAttached || role !== 'app' || terminated !== null) {
        throw new RangeError('catalogue requires one current app link receiver');
      }
      // §4.3/I16: the receiver configures the owner-held reducer — it never
      // installs a second catalogue sequence space and never owns the slices.
      catalogueConfiguration.nodeId = configuration.nodeId;
      catalogueConfiguration.snapshotMaxJcsBytes = configuration.snapshotMaxJcsBytes;
      catalogueConfiguration.onTruncatedRows = configuration.onTruncatedRows;
      catalogueAttached = true;
      // The surface stages through the current transport: after a generation
      // transition its submissions are stale and mutate nothing (F11).
      const transport = transportToken;
      // §4.3/I17: observations through this surface are fenced by the
      // generation that attached it; historical reads stay on the owner API.
      const attachedGeneration = generation;
      // §4.3/I3: termination retires the receiver, so the surface of a
      // terminated generation observes nothing even at its own generation.
      const surfaceLive = (): boolean => attachedGeneration === generation && terminated === null;
      // §8: the receiver is a frozen capability. Its reads hand out deep-frozen
      // slices, never the reducer's mutable working copy.
      const surface: TrunkCatalogueStaging = {
        stage(record) {
          if (!isCatalogueRecord(record.t)) {
            return frozenOutcome({ ok: false, code: 'catalogue-unknown-record', closesLink: false, preAdmission: true });
          }
          const result = dispatchInbound(transport, record);
          if (result.ok) return frozenOutcome({ ok: true } as const);
          return frozenOutcome({
            ok: false,
            code: result.code === 'stale-transport' ? 'sync-state-invalid' : result.code,
            closesLink: result.terminated && result.code !== 'link-terminated',
            preAdmission: result.preAdmission,
          });
        },
        slice: (nodeId) => (surfaceLive() ? freezeDetached(catalogue.slice(nodeId)) : null),
        sliceFor: (scope, nodeId) =>
          (surfaceLive() ? freezeDetached(catalogue.sliceFor(scope, nodeId)) : null),
        retire() {
          throw new TypeError('catalogue retirement belongs to the trunk link (§4.3)');
        },
        reset() {
          throw new TypeError('catalogue reset belongs to the trunk link (§7.5)');
        },
      };
      return Object.freeze(surface);
    },
    catalogueSlice: (nodeId) => freezeDetached(catalogue.slice(nodeId)),
    catalogueSliceFor: (scope, nodeId) => freezeDetached(catalogue.sliceFor(scope, nodeId)),
    watching: () => watching,
    instanceStatus: (instanceId) => effectiveInstanceStatus(instanceId),
    instanceNonce: () => instanceNonce,
    propagationFence: () => propagationFence,
    propagationAck: (xferId) => propAcks.get(xferId) ?? null,
    admittedOutbound: () => Object.freeze([...admitted]),
    settleOutbound(transport, record, delivered) {
      if (inCommand || !isCurrentTransport(transport) || admitted[0] !== record) return false;
      if (!delivered) {
        terminateNow('outbound-delivery-failed');
      } else {
        admitted.shift();
        admittedBytes -= trunkRecordJcsBytes(record).byteLength;
        if (record.t === 'state.part') statePageQueued = false;
      }
      return true;
    },
    expireIfDue(expected) {
      if (inCommand) return false;
      if (expected.generation !== generation || expected.syncGeneration !== syncGeneration) return false;
      enterCommand();
      try {
        if (!expiredAt(commandSampleAt as number)) return false;
        terminateNow('sync-state-invalid');
        return true;
      } finally {
        exitCommand();
      }
    },
    terminate(code, terminateOptions) {
      if (inCommand) throw new RangeError('trunk link command in progress (§3.1)');
      if (terminateOptions?.lifecycleToken !== lifecycleTokenCurrent) {
        throw new RangeError('trunk lifecycle token is stale (§1.2)');
      }
      if (terminated === null) {
        terminateNow(code, terminateOptions?.preAdmission === true);
      }
    },
    termination: () => terminated,
  };
  const operations: TrunkLinkOperations = Object.freeze({
    dispatchOutbound,
    bindTerminal: owner.bindTerminal,
    openTerminal: owner.openTerminal,
    reopenTerminal: owner.reopenTerminal,
    closeTerminal: owner.closeTerminal,
    translateResume: owner.translateResume,
  });
  return Object.freeze(owner);
}
