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
import { TRUNK_RECORD_MAX_BYTES } from './wire.js';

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

export interface TrunkCreditLaneRefusal {
  readonly code: 'record_oversize' | 'invalid_node_id';
}

export interface TrunkCreditLane {
  push(nodeId: string, record: Record<string, unknown>): void;
  pull(): TrunkCreditLanePull | null;
  pullRefusal(): TrunkCreditLaneRefusal | null;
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
  // §7.1/§7.4 rule 2: the encoded cap is per channel class — 8 192 bytes on
  // ch = 1 (catalogue), the full 32 768-byte trunk bound on ch >= 2
  // (terminal records such as a coalesced term.out of 16 384 raw bytes).
  const maxRecordBytes = ch >= 2 ? TRUNK_RECORD_MAX_BYTES : REMOTE_CATALOGUE_RECORD_MAX_BYTES;
  const createWindow = (linkGeneration: number) =>
    createRemoteChannelCreditWindow({
      hopId: options.hopId,
      direction: options.direction,
      ch,
      linkGeneration,
      maxRecordBytes,
    });

  let linkGeneration = options.linkGeneration;
  let creditRevision = 1;
  let window = createWindow(linkGeneration);
  let nextS = 0;
  let refusal: TrunkCreditLaneRefusal | null = null;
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
      refusal = null;
      const head = queue[0];
      if (!head) return null;
      const result = window.send(head.nodeId, jcsBytes(head.record));
      if (!result.ok) {
        if (result.reason === 'credit_exhausted') return null; // paused; record stays queued
        // Typed refusal instead of throwing: an oversize (or badly keyed)
        // record can never cross, so it leaves the queue and the caller
        // reads the refusal from pullRefusal().
        refusal = { code: result.reason };
        queue.shift();
        return null;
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
    pullRefusal(): TrunkCreditLaneRefusal | null {
      return refusal;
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
