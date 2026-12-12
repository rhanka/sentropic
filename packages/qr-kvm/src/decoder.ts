import { QrKvmError } from './errors.js';
import { dropletIndices, xorInto } from './droplets.js';

/** Above this many unknowns the `GF(2)` pass costs more than waiting for peeling. */
const GF2_INACTIVATION_LIMIT = 256;

/** A failed elimination waits for this fraction of the unknowns in fresh constraints. */
const STALL_DIVISOR = 8;

/** What the decoder reads off the wire: the neighbours are derived, never transmitted. */
export interface LtDroplet {
  frameSeq: number;
  ltSeed: number;
  ltDegree: number;
  block: Uint8Array;
}

export interface LtDecoderOptions {
  blockCount: number;
  blockSize: number;
}

interface Row {
  coefficients: Set<number>;
  data: Uint8Array;
}

interface ResidualRow {
  bits: Uint32Array;
  data: Uint8Array;
}

function xorResidual(target: ResidualRow, source: ResidualRow): void {
  for (let word = 0; word < target.bits.length; word++) {
    target.bits[word] = (target.bits[word] as number) ^ (source.bits[word] as number);
  }
  xorInto(target.data, source.data);
}

function hasBit(bits: Uint32Array, column: number): boolean {
  return ((bits[column >>> 5] as number) >>> (column & 31)) % 2 === 1;
}

function singleBit(bits: Uint32Array): number {
  let found = -1;
  for (let word = 0; word < bits.length; word++) {
    let value = bits[word] as number;
    while (value !== 0) {
      const lowest = value & -value;
      if (found >= 0) return -1;
      found = word * 32 + (31 - Math.clz32(lowest));
      value ^= lowest;
    }
  }
  return found;
}

/**
 * Hybrid LT decoder: degree-1 peeling for the bulk, `GF(2)` elimination on the residual
 * system when peeling stalls. Duplicate frame sequences are ignored, so a looped video
 * adds nothing to the linear system.
 */
export class LtDecoder {
  readonly blockCount: number;
  readonly blockSize: number;

  private readonly solved: (Uint8Array | null)[];
  private readonly rows: Row[] = [];
  private readonly pending: Row[] = [];
  private readonly seen = new Set<number>();
  private solvedBlocks = 0;
  private consumed = 0;
  private rowGate = 0;

  constructor(options: LtDecoderOptions) {
    const { blockCount, blockSize } = options;
    if (!Number.isInteger(blockCount) || blockCount < 1) {
      throw new QrKvmError('bad-droplet', 'a block count must be a positive integer');
    }
    if (!Number.isInteger(blockSize) || blockSize < 1) {
      throw new QrKvmError('bad-droplet', 'a block size must be a positive integer');
    }
    this.blockCount = blockCount;
    this.blockSize = blockSize;
    this.solved = new Array<Uint8Array | null>(blockCount).fill(null);
  }

  get solvedCount(): number {
    return this.solvedBlocks;
  }

  /** Accepted, non-duplicate frames: the real cost of the transfer. */
  get consumedFrames(): number {
    return this.consumed;
  }

  get isSolved(): boolean {
    return this.solvedBlocks === this.blockCount;
  }

  /** Feed one authenticated droplet; returns true once every source block is known. */
  addDroplet(frame: LtDroplet): boolean {
    if (this.seen.has(frame.frameSeq)) return this.isSolved;
    if (frame.block.length !== this.blockSize) {
      throw new QrKvmError('bad-droplet', `a droplet block must be ${this.blockSize} bytes`);
    }
    const coefficients = new Set(this.indicesFor(frame));
    this.seen.add(frame.frameSeq);
    this.consumed += 1;
    const row: Row = { coefficients, data: Uint8Array.from(frame.block) };
    this.reduce(row);
    if (row.coefficients.size === 0) return this.isSolved;
    if (row.coefficients.size === 1) this.pending.push(row);
    else this.rows.push(row);
    if (this.peel() > 0) this.rowGate = 0;
    if (!this.isSolved && this.pending.length === 0) this.tryEliminate();
    return this.isSolved;
  }

  /** The recovered plaintext; fails closed while any source block is unknown. */
  solve(): Uint8Array {
    if (!this.isSolved) this.finalize();
    if (!this.isSolved) {
      const missing = this.blockCount - this.solvedBlocks;
      const limit =
        missing > GF2_INACTIVATION_LIMIT
          ? `, beyond the ${GF2_INACTIVATION_LIMIT}-unknown elimination limit`
          : '';
      throw new QrKvmError('incomplete', `${missing} source blocks remain unsolved${limit}`);
    }
    const out = new Uint8Array(this.blockCount * this.blockSize);
    for (let index = 0; index < this.blockCount; index++) {
      out.set(this.solved[index] as Uint8Array, index * this.blockSize);
    }
    return out;
  }

  /** Count the rows that still constrain two or more unknown blocks. */
  private residualRows(): number {
    let count = 0;
    for (const row of this.rows) if (row.coefficients.size >= 2) count += 1;
    return count;
  }

  /** Systematic frames carry block `frameSeq - 1`; repair neighbours come from `ltSeed`. */
  private indicesFor(frame: LtDroplet): number[] {
    if (!Number.isInteger(frame.frameSeq) || frame.frameSeq < 1) {
      throw new QrKvmError('bad-frame-seq', 'a droplet frame sequence starts at 1');
    }
    if (frame.frameSeq <= this.blockCount) {
      if (frame.ltDegree !== 1) {
        throw new QrKvmError('bad-droplet', 'a systematic frame must carry degree 1');
      }
      return [frame.frameSeq - 1];
    }
    if (!Number.isInteger(frame.ltDegree) || frame.ltDegree < 1 || frame.ltDegree > this.blockCount) {
      throw new QrKvmError('bad-droplet', `a droplet degree must be an integer in 1..${this.blockCount}`);
    }
    return dropletIndices(this.blockCount, frame.ltDegree, frame.ltSeed);
  }

  /** Drop already-solved coefficients and XOR their blocks out of the row. */
  private reduce(row: Row): void {
    for (const index of [...row.coefficients]) {
      const block = this.solved[index];
      if (!block) continue;
      xorInto(row.data, block);
      row.coefficients.delete(index);
    }
  }

  /**
   * Record one block and fold it into every residual row that still references it, so a
   * row promoted from `rows` never ends up XOR-ing itself out of its own data.
   */
  private publish(index: number, data: Uint8Array, origin: Row | null): boolean {
    if (this.solved[index]) return false;
    this.solved[index] = data;
    this.solvedBlocks += 1;
    for (const other of this.rows) {
      if (other === origin) {
        other.coefficients.clear();
        continue;
      }
      if (!other.coefficients.delete(index)) continue;
      xorInto(other.data, data);
      if (other.coefficients.size === 1) this.pending.push(other);
    }
    return true;
  }

  /** Propagate every degree-1 row until none is left; returns the blocks it published. */
  private peel(): number {
    let published = 0;
    while (this.pending.length > 0) {
      const row = this.pending.pop() as Row;
      if (row.coefficients.size !== 1) continue;
      const index = [...row.coefficients][0] as number;
      if (this.solved[index]) continue;
      if (this.publish(index, row.data, row)) published += 1;
    }
    return published;
  }

  /**
   * Pay for the `GF(2)` pass only once peeling has stalled and the residual system has
   * lost its bulk, then wait for fresh constraints if the attempt solved nothing.
   */
  private tryEliminate(): void {
    const unsolved = this.blockCount - this.solvedBlocks;
    if (unsolved === 0 || unsolved > GF2_INACTIVATION_LIMIT) return;
    const rows = this.residualRows();
    if (rows < unsolved || rows < this.rowGate) return;
    const before = this.solvedBlocks;
    this.eliminate();
    const published = this.solvedBlocks - before;
    this.rowGate = published > 0 ? 0 : rows + Math.max(1, Math.floor(unsolved / STALL_DIVISOR));
  }

  /**
   * End-of-stream elimination. The throttle in `tryEliminate` holds the `GF(2)` pass back until
   * fresh constraints arrive, so a residual system that became full rank while the gate was still
   * closed would be reported as incomplete. Finalization pays the pass unconditionally inside the
   * supported limit: what is left after it is a rank-deficient system, not deferred computation.
   */
  private finalize(): void {
    if (this.blockCount - this.solvedBlocks > GF2_INACTIVATION_LIMIT) return;
    this.eliminate();
  }

  /**
   * Reduce the residual system over `GF(2)` and publish every row left with a single
   * unknown, so a rank-deficient pass still makes progress instead of paying again.
   */
  private eliminate(): void {
    const unsolved: number[] = [];
    for (let index = 0; index < this.blockCount; index++) {
      if (!this.solved[index]) unsolved.push(index);
    }
    if (unsolved.length === 0) return;
    const column = new Map<number, number>();
    unsolved.forEach((index, position) => column.set(index, position));
    const words = Math.ceil(unsolved.length / 32);
    const residual: ResidualRow[] = [];
    for (const row of this.rows) {
      if (row.coefficients.size < 2) continue;
      const bits = new Uint32Array(words);
      for (const index of row.coefficients) {
        const position = column.get(index);
        if (position === undefined) continue;
        bits[position >>> 5] = (bits[position >>> 5] as number) | (1 << (position & 31));
      }
      residual.push({ bits, data: Uint8Array.from(row.data) });
    }
    let pivotRow = 0;
    for (let col = 0; col < unsolved.length && pivotRow < residual.length; col++) {
      let found = -1;
      for (let candidate = pivotRow; candidate < residual.length; candidate++) {
        if (hasBit((residual[candidate] as ResidualRow).bits, col)) {
          found = candidate;
          break;
        }
      }
      if (found < 0) continue;
      const pivot = residual[found] as ResidualRow;
      residual[found] = residual[pivotRow] as ResidualRow;
      residual[pivotRow] = pivot;
      for (let candidate = 0; candidate < residual.length; candidate++) {
        if (candidate === pivotRow) continue;
        const row = residual[candidate] as ResidualRow;
        if (hasBit(row.bits, col)) xorResidual(row, pivot);
      }
      pivotRow += 1;
    }
    for (const row of residual) {
      const position = singleBit(row.bits);
      if (position < 0) continue;
      const index = unsolved[position];
      if (index === undefined) continue;
      this.publish(index, row.data, null);
    }
    this.peel();
  }
}
