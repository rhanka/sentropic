// Trunk protocol v1 sender-side credit lane (SPEC_EVOL_REMOTE_FASTLANE.md
// §7.4 rule 2, §7.7 Suite 3), reusing the RM-0 relay-evaluator credit
// window (remote/credit-baseline.ts). The lane queues records FIFO, stamps
// the connection-wide catSeq (identical to the window's per-channel record
// ordinal on ch = 1) and the lane-local link sequence s at send time,
// refuses to send at zero credit and resumes at the next ordinal when
// credit advances — across node boundaries. A reconnect resets the window
// and restarts at catSeq = 1 with fresh slices; while records are held,
// steady-state deltas coalesce to the latest projection per node and an
// atomic replacement snapshot supersedes a queued delta.
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import type { FrameDecision } from '../sessions/relay-credit.js';
import {
  createRemoteChannelCreditWindow,
  REMOTE_CATALOGUE_RECORD_MAX_BYTES,
  type RemoteCreditGrant,
} from '../remote/credit-baseline.js';

export interface TrunkCreditLaneOptions {
  readonly hopId: string;
  readonly direction: 'node-to-app' | 'app-to-browser';
  /** Credited channel; ch = 1 (catalogue) and each active ch >= 2. */
  readonly ch?: number;
  readonly linkGeneration: number;
}

export interface TrunkCreditLanePull {
  readonly record: Record<string, unknown>;
  readonly catSeq: number;
  readonly s: number;
  readonly cumulativeBytes: number;
}

export interface TrunkCreditLane {
  push(nodeId: string, record: Record<string, unknown>): void;
  pull(): TrunkCreditLanePull | null;
  applyCredit(grant: RemoteCreditGrant): FrameDecision;
  pendingCount(): number;
  linkGeneration(): number;
  creditRevision(): number;
  reconnect(linkGeneration: number): void;
}

const encoder = new TextEncoder();

const jcsBytes = (value: unknown): number => encoder.encode(jcsCanonicalize(value)).length;

export function createTrunkCreditLane(options: TrunkCreditLaneOptions): TrunkCreditLane {
  const ch = options.ch ?? 1;
  const createWindow = (linkGeneration: number) =>
    createRemoteChannelCreditWindow({
      hopId: options.hopId,
      direction: options.direction,
      ch,
      linkGeneration,
      maxRecordBytes: REMOTE_CATALOGUE_RECORD_MAX_BYTES,
    });

  let linkGeneration = options.linkGeneration;
  let creditRevision = 1;
  let window = createWindow(linkGeneration);
  let nextS = 0;
  const queue: { nodeId: string; record: Record<string, unknown> }[] = [];

  return {
    push(nodeId: string, record: Record<string, unknown>): void {
      if (record.t === 'cat.delta') {
        const index = queue.findIndex(
          (entry) => entry.nodeId === nodeId && entry.record.t === 'cat.delta',
        );
        if (index >= 0) {
          queue[index] = { nodeId, record };
          return;
        }
      }
      if (record.t === 'cat.snapshot.part') {
        for (let i = queue.length - 1; i >= 0; i -= 1) {
          if (queue[i]!.nodeId === nodeId && queue[i]!.record.t === 'cat.delta') {
            queue.splice(i, 1);
          }
        }
      }
      queue.push({ nodeId, record });
    },
    pull(): TrunkCreditLanePull | null {
      const head = queue[0];
      if (!head) return null;
      const result = window.send(head.nodeId, jcsBytes(head.record));
      if (!result.ok) {
        if (result.reason === 'credit_exhausted') return null; // paused; record stays queued
        throw new RangeError(`trunk credit lane record refused: ${result.reason}`);
      }
      head.record.catSeq = result.seq;
      head.record.s = nextS;
      nextS += 1;
      queue.shift();
      return {
        record: head.record,
        catSeq: result.seq,
        s: head.record.s as number,
        cumulativeBytes: result.cumulativeBytes,
      };
    },
    applyCredit(grant: RemoteCreditGrant): FrameDecision {
      const decision = window.applyCredit(grant);
      if (decision === 'allow') {
        creditRevision = grant.creditRevision;
      }
      return decision;
    },
    pendingCount(): number {
      return queue.length;
    },
    linkGeneration(): number {
      return linkGeneration;
    },
    creditRevision(): number {
      return creditRevision;
    },
    reconnect(nextGeneration: number): void {
      linkGeneration = nextGeneration;
      creditRevision = 1;
      window = createWindow(linkGeneration);
      nextS = 0;
      queue.length = 0;
    },
  };
}
