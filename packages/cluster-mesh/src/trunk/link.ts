// Trunk protocol v1 link owner (SPEC_EVOL_REMOTE_FASTLANE.md §7.1, §7.2,
// §7.5): one object owns every piece of link-wide state — the authenticated
// attachment and its node set, the connection generation, the single
// activation gate and the two per-direction `s` sequencers — so a reconnect
// resets shared state exactly once, for every surface at once, before the
// next activation (§7.5), and every operational entry consults that one
// gate. A protocol violation terminates the link for the whole generation;
// a new generation is a new link.
import type { TrunkAttachmentScope } from './catalogue.js';
import { createTrunkLinkSequencer, type TrunkLinkSequencer } from './seq.js';
import { createTrunkActivationGate, type TrunkActivationGate } from './state-sync.js';
import { createTrunkTerminalChannels, type TrunkTerminalChannels } from './terminal.js';

/** §7.1: `s` is scoped per hop and per direction; one trunk link has exactly these two. */
export type TrunkLinkDirection = 'node-to-app' | 'app-to-node';

export interface TrunkLinkOptions {
  /** §7.2: the link's authenticated attachment. */
  readonly attachment: TrunkAttachmentScope;
  /** §7.2: the authenticated node set of that attachment — a node outside it holds no state. */
  readonly authorizedNodes: readonly string[];
  /** Connection generation; starts at 1 and only ever moves forward (§7.5). */
  readonly generation?: number;
  /** Activation-deadline source, for the link's own gate. */
  readonly now?: () => number;
  readonly deadlineMs?: number;
}

/** §7.3 rule 4: a refused record closes the connection, not just the channel. */
export interface TrunkLinkTermination {
  readonly code: string;
  /** True when the record was never admitted (§7.2 pre-activation traffic). */
  readonly preAdmission: boolean;
}

export interface TrunkLink {
  attachment(): TrunkAttachmentScope;
  authorizedNodes(): readonly string[];
  generation(): number;
  /** The one activation gate of this link; the link owns it, no caller supplies one. */
  activationGate(): TrunkActivationGate;
  sequencer(direction: TrunkLinkDirection): TrunkLinkSequencer;
  /** The terminal channel registry of this link generation (§7.2, §7.5). */
  terminals(): TrunkTerminalChannels;
  isNodeAuthorized(nodeId: string): boolean;
  /** The single gate every operational entry checks: open and never terminated. */
  assertActive(): { ok: true } | { ok: false; code: 'sync-state-invalid' };
  /** Register a surface that must be told about every generation transition. */
  onTransition(listener: (generation: number) => void): void;
  transition(nextGeneration: number): void;
  terminate(code: string, options?: { readonly preAdmission?: boolean }): void;
  termination(): TrunkLinkTermination | null;
}

const isIdentifier = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

const requireScope = (attachment: TrunkAttachmentScope): TrunkAttachmentScope => {
  if (!attachment
    || !isIdentifier(attachment.meshId)
    || !isIdentifier(attachment.tenantId)
    || !isIdentifier(attachment.enrolmentRef)) {
    throw new TypeError('trunk link requires an authenticated attachment (§7.2)');
  }
  return attachment;
};

const requireNodes = (nodes: readonly string[]): readonly string[] => {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new TypeError('trunk link requires the authenticated node set of its attachment (§7.2)');
  }
  for (const nodeId of nodes) {
    if (!isIdentifier(nodeId)) {
      throw new TypeError('trunk link requires the authenticated node set of its attachment (§7.2)');
    }
  }
  return [...nodes];
};

export function createTrunkLink(options: TrunkLinkOptions): TrunkLink {
  const attachment = requireScope(options?.attachment);
  const nodes = requireNodes(options.authorizedNodes);
  const authorized = new Set(nodes);
  let generation = options.generation ?? 1;
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new RangeError('trunk link generation is a positive safe integer (§7.5)');
  }
  const gate = createTrunkActivationGate({
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  });
  // §7.1: `s` increases by exactly one per direction across every channel
  // and record type of the link, so both directions are allocated here and
  // nowhere else.
  const sequencers: Record<TrunkLinkDirection, TrunkLinkSequencer> = {
    'node-to-app': createTrunkLinkSequencer(generation),
    'app-to-node': createTrunkLinkSequencer(generation),
  };
  const listeners: ((generation: number) => void)[] = [];
  let terminated: TrunkLinkTermination | null = null;
  let terminalRegistry: TrunkTerminalChannels | null = null;

  // One registry per generation: it reads the link's generation, so a
  // transition invalidates the bindings a caller still holds.
  const terminals = (): TrunkTerminalChannels => {
    if (terminalRegistry === null) {
      terminalRegistry = createTrunkTerminalChannels({
        attachment,
        activationGate: gate,
        authorizedNodes: nodes,
        linkGeneration: () => generation,
      });
    }
    return terminalRegistry;
  };

  return {
    attachment: () => attachment,
    authorizedNodes: () => nodes,
    generation: () => generation,
    activationGate: () => gate,
    sequencer: (direction) => {
      const sequencer = sequencers[direction];
      if (sequencer === undefined) {
        throw new RangeError(`unknown trunk link direction: ${String(direction)}`);
      }
      return sequencer;
    },
    isNodeAuthorized: (nodeId) => authorized.has(nodeId),
    terminals,
    assertActive: () => (terminated === null && gate.assertOpen().ok
      ? { ok: true }
      : { ok: false, code: 'sync-state-invalid' }),
    onTransition(listener) {
      listeners.push(listener);
    },
    transition(nextGeneration) {
      if (!Number.isSafeInteger(nextGeneration) || nextGeneration <= generation) {
        throw new RangeError('trunk link generation only ever moves forward (§7.5)');
      }
      generation = nextGeneration;
      terminated = null;
      // §7.5: shared state is reset once per transition — the gate closes
      // and both `s` spaces restart — then every bound surface synchronizes
      // before the next activation. No surface resets shared state itself.
      gate.reset();
      sequencers['node-to-app'].reset(nextGeneration);
      sequencers['app-to-node'].reset(nextGeneration);
      terminalRegistry = null;
      for (const listener of [...listeners]) listener(nextGeneration);
    },
    terminate(code, terminateOptions) {
      if (terminated === null) {
        terminated = { code, preAdmission: terminateOptions?.preAdmission === true };
      }
    },
    termination: () => terminated,
  };
}
