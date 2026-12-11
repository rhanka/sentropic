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
import type { TrunkAttachmentScope } from './catalogue.js';
import {
  createTrunkLinkSequencer,
  type TrunkSequenceSnapshot,
  type TrunkSequencePort,
} from './seq.js';
import {
  buildTrunkStateApplied,
  createTrunkAuthorityStaging,
  TRUNK_ACTIVATION_DEADLINE_MS,
  type TrunkAuthorityStaging,
} from './state-sync.js';
import {
  buildTrunkTermOpen,
  buildTrunkTermOpened,
  createTrunkTerminalChannels,
  type TrunkTerminalChannel,
  type TrunkTerminalChannelBind,
  type TrunkTerminalChannels,
  type TrunkTerminalOpenRequest,
} from './terminal.js';
import { validateTrunkRecord } from './records.js';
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
  readonly sequences: TrunkSequenceSnapshot;
  readonly termination: TrunkLinkTermination | null;
}

/**
 * §1.2: an opaque, owner-issued capability. It binds the owner identity, the
 * generation, the authenticated attachment and the local role, and every use
 * rechecks currentness: possessing a credential from a previous generation is
 * insufficient. It allocates only the outbound direction and observes only
 * the inbound one — a capability never acts for the peer's sequence space.
 */
export interface TrunkLinkCapability extends TrunkSequencePort {
  readonly purpose: string;
  readonly direction: TrunkLinkDirection;
  assertOpen(): TrunkOpenVerdict;
  assertActive(): TrunkOpenVerdict;
  attachment(): TrunkAttachmentScope;
  isNodeAuthorized(nodeId: string): boolean;
  snapshot(): TrunkLinkSnapshot;
}

/** Payload of an authorized `term.opened` emission (§7.2). */
export interface TrunkLinkTerminalOpen {
  readonly sid: string;
  /** The node the authenticated attachment authorizes — never a self-declared peer. */
  readonly nodeId: string;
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
  readonly sid: string;
  /** The node the authenticated attachment authorizes — never a self-declared peer. */
  readonly nodeId: string;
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
  | { readonly ok: true; readonly record: Record<string, unknown>; readonly s: number }
  | { readonly ok: false; readonly code: string };

export interface TrunkLinkOwner {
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
  /** §2.2/§7.5: install a fresh generation. Repeated, decreasing or invalid ones are refused. */
  beginGeneration(nextGeneration: number): TrunkTransport;
  issueCapability(input: {
    readonly purpose: string;
    readonly direction: TrunkLinkDirection;
    readonly transport?: TrunkTransport;
  }): TrunkLinkCapability;
  /** §7.2: requester-side terminal channel allocation inside this generation. */
  bindTerminal(input: TrunkTerminalOpenRequest): TrunkTerminalChannelBind;
  /** An immutable copy of a current binding, or null when the gate exposes none. */
  binding(sid: string): TrunkTerminalChannel | null;
  openTerminal(capability: TrunkLinkCapability, input: TrunkLinkTerminalOpen): TrunkLinkTerminalDispatch;
  reopenTerminal(capability: TrunkLinkCapability, input: TrunkLinkTerminalReopen): TrunkLinkTerminalDispatch;
  /** The single activation predicate every operational entry consults (§2.1). */
  assertActive(): TrunkOpenVerdict;
  /** §3.1: the one inbound entry of this connection. */
  dispatchInbound(transport: TrunkTransport, record: unknown): TrunkInboundResult;
  /** §3.3: the one outbound entry; a refused candidate consumes no `s`. */
  dispatchOutbound(candidate: unknown): TrunkOutboundResult;
  terminate(code: string, options?: { readonly preAdmission?: boolean }): void;
  termination(): TrunkLinkTermination | null;
}

/**
 * Lot B: the matrix in `lifecycle.ts` decides admission. Every operational
 * family (catalogue, terminal, credit, instance, propagation, watch) still
 * keeps its domain algorithm in its own module: the link observes the slot
 * and refuses the record as not admitted until that owner is wired (Lots C–E).
 */

const CLOSED = (): TrunkOpenVerdict => ({ ok: false, code: 'sync-state-invalid' });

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

export function createTrunkLinkOwner(options: TrunkLinkOwnerOptions): TrunkLinkOwner {
  const attachment = copyScope(options?.attachment);
  const nodes = copyNodes(options.authorizedNodes);
  const role = options.role;
  if (role !== 'node' && role !== 'app') {
    throw new TypeError('trunk link requires the local endpoint role (§2.1)');
  }
  const directions = directionOf(role);
  const now = options.now ?? (() => Date.now());
  const deadlineMs = options.deadlineMs ?? TRUNK_ACTIVATION_DEADLINE_MS;
  const authorized = new Set(nodes);

  let generation = 1;
  let transportId = `transport-${generation}`;
  let phase: TrunkLinkPhase = 'HANDSHAKING';
  let deadlineAt: number | null = null;
  let syncGeneration: number | null = null;
  let terminated: TrunkLinkTermination | null = null;

  // §7.1: `s` increases by exactly one per direction across every channel
  // and record type of the link, so both counters live here and nowhere else.
  const sequences = {
    'node-to-app': createTrunkLinkSequencer(generation),
    'app-to-node': createTrunkLinkSequencer(generation),
  } as const;

  // Owner-issued capabilities, resolved by object identity: an object that
  // was not issued here is not a capability (unforgeable through the API).
  const capabilityTokens = new WeakMap<object, {
    readonly generation: number;
    readonly direction: TrunkLinkDirection;
  }>();

  // §7.2: activation is a derived predicate over the phase, never an
  // independently writable flag, and the deadline is enforced at or beyond
  // it even when no timer callback has run (I4).
  const expired = (): boolean =>
    (phase === 'INITIAL_SYNC' || phase === 'REFRESHING')
    && deadlineAt !== null
    && now() >= deadlineAt;
  const assertActive = (): TrunkOpenVerdict =>
    (terminated === null && phase === 'ACTIVE' ? { ok: true } : CLOSED());
  // §7.2: established operational traffic is permitted while the link is
  // optimizing authority as well, so the operational predicate is broader
  // than the activation predicate itself.
  const assertOpen = (): TrunkOpenVerdict =>
    (terminated === null && (phase === 'ACTIVE' || phase === 'REFRESHING')
      ? { ok: true }
      : CLOSED());

  let terminalRegistry: TrunkTerminalChannels | null = null;
  const terminals = (): TrunkTerminalChannels => {
    if (terminalRegistry === null) {
      terminalRegistry = createTrunkTerminalChannels({
        attachment,
        activationGate: { assertOpen },
        authorizedNodes: nodes,
        linkGeneration: () => generation,
      });
    }
    return terminalRegistry;
  };


  // §7.2: the node acknowledges an applied image; the app opens the gate only
  // after checking the current authority, so only the activation record does.
  const authority: TrunkAuthorityStaging = createTrunkAuthorityStaging({
    activationGate: { assertOpen },
  });

  const isCurrentTransport = (transport: TrunkTransport | undefined): boolean =>
    transport !== undefined
    && transport.generation === generation
    && transport.id === transportId;

  const currentTransport = (): TrunkTransport =>
    Object.freeze({ id: transportId, generation });

  const terminateNow = (code: string, preAdmission = false): void => {
    if (terminated === null) terminated = Object.freeze({ code, preAdmission });
    phase = 'TERMINATED';
    deadlineAt = null;
  };

  const snapshot = (): TrunkLinkSnapshot => Object.freeze({
    generation,
    role,
    phase,
    attachment,
    authorizedNodes: nodes,
    activationDeadlineAt: deadlineAt,
    syncGeneration,
    sequences: Object.freeze({
      'node-to-app': sequences['node-to-app'].peek(),
      'app-to-node': sequences['app-to-node'].peek(),
    }),
    termination: terminated,
  });

  const capabilityCurrent = (capability: TrunkLinkCapability): boolean => {
    const token = capabilityTokens.get(capability);
    return token !== undefined && token.generation === generation && terminated === null;
  };

  const requireCapability = (capability: TrunkLinkCapability): void => {
    if (!capabilityCurrent(capability)) {
      throw new RangeError('trunk capability belongs to a previous generation (§1.2)');
    }
  };

  const issueCapability: TrunkLinkOwner['issueCapability'] = ({ purpose, direction, transport }) => {
    if (typeof purpose !== 'string' || purpose.length === 0) {
      throw new TypeError('trunk capability requires a purpose (§1.2)');
    }
    if (direction !== 'node-to-app' && direction !== 'app-to-node') {
      throw new RangeError(`unknown trunk link direction: ${String(direction)}`);
    }
    if (transport !== undefined && !isCurrentTransport(transport)) {
      throw new RangeError('trunk capability requires the current transport (§1.2)');
    }
    const issuedAt = generation;
    const capability: TrunkLinkCapability = Object.freeze({
      purpose,
      direction,
      generation: () => issuedAt,
      next: () => {
        requireCapability(capability);
        if (direction !== directions.outbound) {
          throw new RangeError('trunk capability may not allocate the inbound direction (§7.1)');
        }
        return sequences[direction].next();
      },
      observe: (s: number) => {
        if (typeof s !== 'number' || !capabilityCurrent(capability)) return false;
        if (direction !== directions.inbound) return false;
        return sequences[direction].observe(s);
      },
      peek: () => {
        requireCapability(capability);
        return sequences[direction].peek();
      },
      assertOpen: () => (capabilityCurrent(capability) ? assertOpen() : CLOSED()),
      assertActive: () => (capabilityCurrent(capability) ? assertActive() : CLOSED()),
      attachment: () => attachment,
      isNodeAuthorized: (nodeId: string) => capabilityCurrent(capability) && authorized.has(nodeId),
      snapshot: () => snapshot(),
    });
    capabilityTokens.set(capability, { generation: issuedAt, direction });
    return capability;
  };

  const boundChannel = (
    capability: TrunkLinkCapability,
    input: { readonly sid: string; readonly nodeId: string; readonly ch?: number },
  ): { ok: true; channel: TrunkTerminalChannel } | { ok: false; code: string } => {
    if (!capabilityCurrent(capability) || terminated !== null || !assertOpen().ok) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    const channel = terminals().channel(input.sid);
    if (!channel || !authorized.has(input.nodeId)) {
      return { ok: false, code: 'terminal-unauthorized' };
    }
    if (channel.nodeId !== input.nodeId) {
      return { ok: false, code: 'terminal-node-mismatch' };
    }
    if (input.ch !== undefined && input.ch !== channel.ch) {
      return { ok: false, code: 'terminal-channel-mismatch' };
    }
    return { ok: true, channel };
  };

  const dispatchInbound: TrunkLinkOwner['dispatchInbound'] = (transport, record) => {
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
    const schema = validateTrunkRecord(record);
    if (!schema.ok) {
      // §3.2: wire data without a trustworthy envelope never reaches observation.
      terminateNow(schema.code, true);
      return {
        ok: false, code: schema.code, observed: false, terminated: true, preAdmission: true,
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
    const fields = record as Record<string, unknown>;
    // 6. Commit: the phase transitions of §2.2, with the authority image
    // staged inside the same aggregate.
    if (type === 'ready') {
      if (phase !== 'HANDSHAKING') return refusal('sync-state-invalid');
      syncGeneration = fields.syncGeneration as number;
      deadlineAt = now() + deadlineMs;
      phase = 'INITIAL_SYNC';
      return { ok: true, observed: true, emitted: [] };
    }
    if (type === 'state.begin' || type === 'state.part' || type === 'state.end') {
      // §2.2: an authority change on an operational link re-opens
      // synchronization without touching the connection generation, the
      // terminal bindings, the catalogue counters or the credit ledgers.
      const enteringRefresh = type === 'state.begin' && phase === 'ACTIVE';
      if (enteringRefresh) {
        phase = 'REFRESHING';
        if (deadlineAt === null) deadlineAt = now() + deadlineMs;
        authority.reset();
      }
      let staged = authority.stage(record);
      if (!staged.ok && type === 'state.begin' && !enteringRefresh) {
        // §2.2: a newer image restarts synchronization with the next
        // syncGeneration and preserves the original activation deadline.
        authority.reset();
        staged = authority.stage(record);
      }
      if (!staged.ok) return refusal('sync-state-invalid');
      if (type === 'state.begin') syncGeneration = fields.syncGeneration as number;
      const emitted: Record<string, unknown>[] = [];
      if (type === 'state.end') {
        const applied = authority.activeImage();
        if (applied === null) return refusal('sync-state-invalid');
        syncGeneration = applied.syncGeneration;
        if (role === 'node') {
          emitted.push(buildTrunkStateApplied(applied, sequences['node-to-app'].next()));
        }
      }
      return { ok: true, observed: true, emitted };
    }
    if (type === 'state.active') {
      const applied = authority.activeImage();
      if (applied === null) return refusal('sync-state-invalid');
      if (
        fields.syncGeneration !== applied.syncGeneration
        || fields.stateRevision !== applied.stateRevision
        || fields.imageSha256 !== applied.imageSha256
      ) {
        return refusal('sync-state-invalid');
      }
      phase = 'ACTIVE';
      deadlineAt = null;
      return { ok: true, observed: true, emitted: [] };
    }
    if (type === 'state.applied') {
      // §7.2/§7.5: the node's acknowledgement completes the app-side refresh.
      phase = 'ACTIVE';
      deadlineAt = null;
      return { ok: true, observed: true, emitted: [] };
    }
    if (!isTrunkLifecycleRecord(type)) {
      // §3.1: the link owns the slot, the family owner owns the record. Until
      // that owner is wired the record is refused, never silently applied.
      return {
        ok: false, code: 'record-not-admitted', observed: true, terminated: false, preAdmission: false,
      };
    }
    return { ok: true, observed: true, emitted: [] };
  };

  const dispatchOutbound: TrunkLinkOwner['dispatchOutbound'] = (candidate) => {
    if (terminated !== null) return { ok: false, code: 'link-terminated' };
    const type = (candidate as Record<string, unknown> | undefined)?.t;
    if (typeof type !== 'string' || type.length === 0) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    // §3.3: currentness, lifecycle and authorization come first, so a refused
    // local request never consumes a sequence number.
    if (!trunkOutboundVerdict(type, role, phase).ok) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    // Validate the candidate against its prospective `s`, then commit the
    // allocation and the ordered admission together.
    const prospective: Record<string, unknown> = {
      ...(candidate as Record<string, unknown>),
      s: sequences[directions.outbound].peek(),
    };
    const schema = validateTrunkRecord(prospective);
    if (!schema.ok) return { ok: false, code: schema.code };
    if (!isTrunkLifecycleRecord(type)) {
      return { ok: false, code: 'record-not-admitted' };
    }
    if (type === 'state.begin') {
      if (phase === 'ACTIVE') {
        phase = 'REFRESHING';
        if (deadlineAt === null) deadlineAt = now() + deadlineMs;
        authority.reset();
      }
      if (!authority.stage(prospective).ok) return { ok: false, code: 'sync-state-invalid' };
      syncGeneration = prospective.syncGeneration as number;
    } else if (type === 'state.part' || type === 'state.end') {
      if (!authority.stage(prospective).ok) return { ok: false, code: 'sync-state-invalid' };
      if (type === 'state.end') {
        const applied = authority.activeImage();
        if (applied === null) return { ok: false, code: 'sync-state-invalid' };
        syncGeneration = applied.syncGeneration;
      }
    } else if (type === 'state.active') {
      const applied = authority.activeImage();
      if (applied === null) return { ok: false, code: 'sync-state-invalid' };
      if (
        prospective.syncGeneration !== applied.syncGeneration
        || prospective.stateRevision !== applied.stateRevision
        || prospective.imageSha256 !== applied.imageSha256
      ) {
        return { ok: false, code: 'sync-state-invalid' };
      }
    }
    const s = sequences[directions.outbound].next();
    if (type === 'ready') {
      // §2.2/§7.2: the node's readiness starts the activation deadline.
      syncGeneration = prospective.syncGeneration as number;
      deadlineAt = now() + deadlineMs;
      phase = 'INITIAL_SYNC';
    }
    if (type === 'state.active') {
      phase = 'ACTIVE';
      deadlineAt = null;
    }
    return { ok: true, record: Object.freeze(prospective), s };
  };

  return {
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
    beginGeneration(nextGeneration) {
      if (!Number.isSafeInteger(nextGeneration) || nextGeneration <= generation) {
        throw new RangeError('trunk link generation only ever moves forward (§7.5)');
      }
      // §7.5 / I2 / I5: one transition replaces every connection-local
      // component exactly once, before any surface can observe a mix.
      generation = nextGeneration;
      transportId = `transport-${generation}`;
      phase = 'HANDSHAKING';
      deadlineAt = null;
      syncGeneration = null;
      terminated = null;
      sequences['node-to-app'].reset(nextGeneration);
      sequences['app-to-node'].reset(nextGeneration);
      authority.reset();
      terminalRegistry = null;
      return currentTransport();
    },
    issueCapability,
    bindTerminal: (input) => terminals().open(input),
    binding: (sid) => (assertOpen().ok ? terminals().channel(sid) : null),
    openTerminal(capability, input) {
      if (capability?.direction !== directions.outbound) {
        return { ok: false, code: 'terminal-unauthorized' };
      }
      const bound = boundChannel(capability, input);
      if (!bound.ok) return bound;
      const built = buildTrunkTermOpened(
        {
          sid: input.sid,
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
        sequences['node-to-app'],
        { assertOpen },
        bound.channel.ch,
      );
      return built.ok ? { ok: true, record: built.record, channel: bound.channel } : built;
    },
    reopenTerminal(capability, input) {
      if (capability?.direction !== directions.outbound) {
        return { ok: false, code: 'terminal-unauthorized' };
      }
      const bound = boundChannel(capability, input);
      if (!bound.ok) return bound;
      // §7.5: the trunk re-open is the prescribed `term.open`, never
      // `resume` — §7.2 reserves `resume` for the browser→app hop.
      const built = buildTrunkTermOpen(
        {
          sid: input.sid,
          mode: input.mode,
          afterSeq: input.afterSeq,
          receivedSegBytes: input.receivedSegBytes,
          cols: input.cols,
          rows: input.rows,
        },
        sequences[directions.outbound],
        { assertOpen },
        bound.channel.ch,
      );
      return built.ok ? { ok: true, record: built.record, channel: bound.channel } : built;
    },
    assertActive,
    dispatchInbound,
    dispatchOutbound,
    terminate(code, terminateOptions) {
      if (terminated === null) {
        terminateNow(code, terminateOptions?.preAdmission === true);
      }
    },
    termination: () => terminated,
  };
}
