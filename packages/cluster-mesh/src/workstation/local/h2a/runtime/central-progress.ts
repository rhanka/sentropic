/**
 * Passive progress counters of one central (#826 increment A1, design r2 §3.1-3.2).
 *
 * These values are the only progress evidence a stuck central can still publish,
 * so every one of them is read from memory: no lock attempt, no file access, no
 * child process. A frozen loop keeps answering with its last counters, which is
 * what lets an outside observer tell "no progress" from "no answer at all".
 * Observation only: nothing here decides, signals or starts anything.
 */

/** One lock file's local FIFO, as an outside reader sees it. */
export interface CentralLockQueueSnapshot {
  /** Turns outstanding on the queue: the live holder and any waiters. */
  depth: number;
  /** Turns granted since process start; it never moves backwards. */
  holderSeq: number;
  /** Label of the live holder, or null when nothing is held. */
  holderLabel: string | null;
}

export interface CentralProgressSnapshot {
  sweepSeq: number;
  requestsCompleted: number;
  closingSince: number | null;
  lockQueue: CentralLockQueueSnapshot;
}

export interface CentralProgress {
  sweepCompleted(): void;
  requestCompleted(): void;
  markClosing(now: number): void;
  snapshot(): CentralProgressSnapshot;
}

export function createCentralProgress(readLockQueue: () => CentralLockQueueSnapshot): CentralProgress {
  let sweepSeq = 0;
  let requestsCompleted = 0;
  let closingSince: number | null = null;
  return {
    sweepCompleted() { sweepSeq += 1; },
    requestCompleted() { requestsCompleted += 1; },
    // First stamp wins: a close that hangs (H2a) must read as one frozen
    // instant, never as an age that keeps growing.
    markClosing(now: number) { closingSince ??= now; },
    snapshot() { return { sweepSeq, requestsCompleted, closingSince, lockQueue: readLockQueue() }; }
  };
}
