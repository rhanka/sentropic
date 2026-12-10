// Trunk protocol v1 link sequence allocation (§7.1): `s` is scoped per hop
// and per direction — it increases by exactly one per direction within one
// connection generation, across every channel and record type on a link.
// One sequencer per (link, direction, generation) is therefore shared by
// the handshake builders, the authority-sync builders, the terminal
// builders and the credit lane, so no two records on one link repeat `s`
// and none is gapped. A missing or repeated `s` closes the connection.
export interface TrunkLinkSequencer {
  next(): number;
  peek(): number;
  observe(s: number): boolean;
  reset(generation?: number): void;
  generation(): number;
}

export type TrunkSInput = number | TrunkLinkSequencer;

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
