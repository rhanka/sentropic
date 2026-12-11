// Trunk protocol v1 link sequencing (SPEC_EVOL_REMOTE_FASTLANE.md §7.1):
// `s` is scoped per hop and per direction — it increases by exactly one per
// direction within one connection generation, across every channel and
// record type on a link. One counter per (link, direction, generation) is
// shared by the handshake, authority-sync, terminal and credit builders, so
// no two records on one link repeat `s` and none is gapped.
//
// The mutable counter belongs to the link owner alone (DESIGN-state-model.md
// §1.1). A surface receives an owner-issued capability that is structurally
// a TrunkSequencePort and whose every call rechecks currentness; the
// standalone factory below only wires the bounded algorithms outside a link
// and never carries link state (Lot F replaces that wiring with the owner).
export interface TrunkSequencePort {
  next(): number;
  observe(s: number): boolean;
  peek(): number;
  generation(): number;
}

export interface TrunkLinkSequencer extends TrunkSequencePort {
  reset(generation?: number): void;
}

/** One immutable view of both directional `s` positions (§7.1). */
export interface TrunkSequenceSnapshot {
  readonly 'node-to-app': number;
  readonly 'app-to-node': number;
}

export type TrunkSInput = number | TrunkSequencePort;

export function takeTrunkS(input: TrunkSInput): number {
  return typeof input === 'number' ? input : input.next();
}

export function createTrunkLinkSequencer(generation = 1): TrunkLinkSequencer {
  let expected = 0;
  let currentGeneration = generation;
  return {
    next(): number {
      const s = expected;
      expected += 1;
      return s;
    },
    peek(): number {
      return expected;
    },
    observe(s: number): boolean {
      if (s !== expected) return false;
      expected += 1;
      return true;
    },
    reset(nextGeneration?: number): void {
      expected = 0;
      if (nextGeneration !== undefined) currentGeneration = nextGeneration;
    },
    generation(): number {
      return currentGeneration;
    },
  };
}
