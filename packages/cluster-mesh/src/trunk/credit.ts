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
import { validateTrunkRecord } from './records.js';
import type { TrunkLinkSequencer } from './seq.js';
import type { TrunkActivationGate } from './state-sync.js';

export interface TrunkCreditLaneOptions {
  readonly hopId: string;
  readonly direction: 'node-to-app' | 'app-to-browser';
  /** Credited channel; ch = 1 (catalogue) and each active ch >= 2. */
  readonly ch?: number;
  readonly linkGeneration: number;
  /** Shared link-wide `s` sequencer for this lane's direction (§7.1). */
  readonly sSequencer: TrunkLinkSequencer;
  /** Authenticated attachment key (see trunkAttachmentKey) scoping queued coalescing (§7.2). */
  readonly attachmentKey: string;
  /** §7.2: mandatory — nothing but sync and link maintenance crosses until state.active. */
  readonly activationGate: TrunkActivationGate;
}

export interface TrunkCreditLanePull {
  readonly record: Record<string, unknown>;
  readonly catSeq: number;
  readonly s: number;
  readonly cumulativeBytes: number;
}

export interface TrunkCreditLaneRefusal {
  /**
   * `sync-state-invalid` is the closed-activation refusal (§7.2): nothing
   * crossed and the lane stays paused with its queue intact until
   * state.active. Every other code drops the head record for good.
   */
  readonly code: 'record_oversize' | 'invalid_node_id' | 'invalid_record' | 'sync-state-invalid';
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

const DELTA_MAX_ENTRIES = 16;

interface QueuedRecord {
  nodeId: string;
  scopeKey: string;
  record: Record<string, unknown>;
}

// §7.4 rule 2(b): while out of credit the lane coalesces the latest bounded
// projection — queued deltas merge at projection level (a later upsert wins
// per sid, a later remove drops the upsert, a later upsert cancels an
// earlier remove), never by replacing a queued diff, whose upserts/removes
// the receiver would otherwise lose.
const mergeDeltaRecords = (
  base: Record<string, unknown>,
  next: Record<string, unknown>,
): { upserts: Record<string, unknown>[]; removes: string[] } => {
  const upserts = new Map<string, Record<string, unknown>>();
  const removes = new Set<string>();
  const apply = (delta: Record<string, unknown>): void => {
    for (const row of delta.upserts as Record<string, unknown>[]) {
      upserts.set(row.sid as string, row);
      removes.delete(row.sid as string);
    }
    for (const sid of delta.removes as string[]) {
      upserts.delete(sid);
      removes.add(sid);
    }
  };
  apply(base);
  apply(next);
  return { upserts: [...upserts.values()], removes: [...removes] };
};

const splitDeltaRecords = (
  template: Record<string, unknown>,
  merged: { upserts: Record<string, unknown>[]; removes: string[] },
): Record<string, unknown>[] => {
  const entries: (Record<string, unknown> | string)[] = [...merged.upserts, ...merged.removes];
  const records: Record<string, unknown>[] = [];
  for (let index = 0; index < entries.length; index += DELTA_MAX_ENTRIES) {
    const chunk = entries.slice(index, index + DELTA_MAX_ENTRIES);
    records.push({
      ...template,
      upserts: chunk.filter((entry) => typeof entry !== 'string'),
      removes: chunk.filter((entry): entry is string => typeof entry === 'string'),
    });
  }
  return records.length > 0 ? records : [{ ...template, upserts: [], removes: [] }];
};

const encoder = new TextEncoder();

const jcsBytes = (value: unknown): number => encoder.encode(jcsCanonicalize(value)).length;

export function createTrunkCreditLane(options: TrunkCreditLaneOptions): TrunkCreditLane {
  if (!options?.sSequencer) {
    throw new TypeError('trunk credit lane requires the shared link sSequencer (§7.1)');
  }
  if (!options?.attachmentKey) {
    throw new TypeError('trunk credit lane requires the authenticated attachmentKey (§7.2)');
  }
  if (!options?.activationGate) {
    throw new TypeError('trunk credit lane requires the trunk activation gate (§7.2)');
  }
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
  const sequencer = options.sSequencer;
  let refusal: TrunkCreditLaneRefusal | null = null;
  const queue: QueuedRecord[] = [];

  return {
    push(nodeId: string, record: Record<string, unknown>): void {
      const scopeKey = `${options.attachmentKey}\u0000${nodeId}`;
      if (record.t === 'cat.delta') {
        let index = -1;
        for (let i = queue.length - 1; i >= 0; i -= 1) {
          if (queue[i]!.scopeKey === scopeKey && queue[i]!.record.t === 'cat.delta') {
            index = i;
            break;
          }
        }
        if (index >= 0) {
          const merged = mergeDeltaRecords(queue[index]!.record, record);
          const parts = splitDeltaRecords(queue[index]!.record, merged);
          queue.splice(index, 1, ...parts.map((part) => ({ nodeId, scopeKey, record: part })));
          return;
        }
      }
      if (record.t === 'cat.snapshot.part' || record.t === 'cat.snapshot.end') {
        // A replacement snapshot supersedes queued deltas and the queued
        // parts/end of any superseded snapshot for this node; sending the
        // abandoned parts later would interleave into the new staging.
        for (let i = queue.length - 1; i >= 0; i -= 1) {
          const queued = queue[i]!;
          if (queued.scopeKey !== scopeKey) continue;
          if (
            queued.record.t === 'cat.delta'
            || ((queued.record.t === 'cat.snapshot.part' || queued.record.t === 'cat.snapshot.end')
              && queued.record.snapId !== record.snapId)
          ) {
            queue.splice(i, 1);
          }
        }
      }
      queue.push({ nodeId, scopeKey, record });
    },
    pull(): TrunkCreditLanePull | null {
      refusal = null;
      // §7.2: until state.active only sync and connection maintenance may
      // cross. The lane pauses without consuming the head record, stamping
      // a catSeq or taking an s, so activation alone releases the queue.
      if (!options.activationGate.assertOpen().ok) {
        refusal = { code: 'sync-state-invalid' };
        return null;
      }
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
      // catSeq is a ch = 1 catalogue field only (§7.2): the closed
      // schemas refuse it as an unknown field on every other record, so
      // a ch >= 2 lane stamps only the window ordinal into its result.
      if (ch === 1) head.record.catSeq = result.seq;
      head.record.s = sequencer.next();
      // The final wire form is validated before it leaves the lane, so
      // a schema-invalid record is a typed refusal here, never a
      // receiver-side refusal after sending.
      if (!validateTrunkRecord(head.record).ok) {
        refusal = { code: 'invalid_record' };
        queue.shift();
        return null;
      }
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
      // Link-generation teardown owns both resets (§7.5): the shared
      // direction sequencer restarts for the new generation and the link is
      // closed again until the next state.active.
      sequencer.reset(nextGeneration);
      options.activationGate.reset();
      queue.length = 0;
    },
  };
}
