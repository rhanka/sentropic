// Trunk protocol v1 sender-side credit lane (SPEC_EVOL_REMOTE_FASTLANE.md
// §7.4 rule 2, §7.7 Suite 3), reusing the RM-0 relay-evaluator credit
// window (remote/credit-baseline.ts). The lane queues records FIFO, stamps
// the connection-wide catSeq (identical to the window's per-channel record
// ordinal on ch = 1) and the lane-local link sequence s at send time,
// refuses to send at zero credit and resumes at the next ordinal when
// credit advances — across node boundaries. A link generation transition
// resets the window and restarts at catSeq = 1 with fresh slices, and it
// belongs to the link owner (§7.5): a lane never resets the shared
// sequencer or activation gate. While records are held, steady-state
// deltas coalesce to the latest projection per node and an atomic
// replacement snapshot supersedes a queued delta.
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import type { FrameDecision } from '../sessions/relay-credit.js';
import {
  createRemoteChannelCreditWindow,
  REMOTE_CATALOGUE_RECORD_MAX_BYTES,
  type RemoteCreditGrant,
} from '../remote/credit-baseline.js';
import { TRUNK_RECORD_MAX_BYTES } from './wire.js';
import { validateTrunkRecord } from './records.js';
import type { TrunkLinkOwner, TrunkLinkDirection } from './link.js';
import type { TrunkSequencePort } from './seq.js';
import type { TrunkActivationPredicate } from './state-sync.js';

export interface TrunkCreditLaneOptions {
  readonly hopId: string;
  readonly direction: 'node-to-app' | 'app-to-browser';
  /** Credited channel; ch = 1 (catalogue) and each active ch >= 2. */
  readonly ch?: number;
  /**
   * §7.5: the owning link. When supplied, the link owns the generation, the
   * activation gate and the direction sequencer, and this lane resets none
   * of them.
   */
  readonly link?: TrunkLinkOwner;
  /** Standalone wiring: the link generation of this lane (§7.5). */
  readonly linkGeneration?: number;
  /** Standalone wiring: the shared link-wide `s` sequencer for this lane's direction (§7.1). */
  readonly sSequencer?: TrunkSequencePort;
  /** Authenticated attachment key (see trunkAttachmentKey) scoping queued coalescing (§7.2). */
  readonly attachmentKey: string;
  /** Standalone wiring: the trunk activation gate (§7.2) — nothing but sync crosses until state.active. */
  readonly activationGate?: TrunkActivationPredicate;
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

/** §7.1: a lane's direction names its hop; only the trunk's node→app lane attaches to a trunk link. */
const linkDirectionOf = (direction: TrunkCreditLaneOptions['direction']): TrunkLinkDirection => {
  if (direction === 'node-to-app') return 'node-to-app';
  throw new TypeError('a browser-hop credit lane owns its own generation, never the trunk link (§7.5)');
};

export function createTrunkCreditLane(options: TrunkCreditLaneOptions): TrunkCreditLane {
  const link = options?.link;
  if (link === undefined) {
    if (!options?.sSequencer) {
      throw new TypeError('trunk credit lane requires the shared link sSequencer (§7.1)');
    }
    if (!options?.activationGate) {
      throw new TypeError('trunk credit lane requires the trunk activation gate (§7.2)');
    }
    if (!Number.isSafeInteger(options.linkGeneration) || (options.linkGeneration as number) < 1) {
      throw new RangeError('trunk credit lane requires a positive link generation (§7.5)');
    }
  } else if (
    options.sSequencer !== undefined
    || options.activationGate !== undefined
    || options.linkGeneration !== undefined
  ) {
    // One owner for link-wide state: a lane wired to a link cannot also be
    // handed the shared sequencer or gate it would otherwise reset (§7.5).
    throw new TypeError('trunk credit lane takes generation, gate and s from its link, never from a second owner (§7.5)');
  }
  if (!options?.attachmentKey) {
    throw new TypeError('trunk credit lane requires the authenticated attachmentKey (§7.2)');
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

  let linkGeneration = link === undefined ? options.linkGeneration as number : link.generation();
  let creditRevision = 1;
  let window = createWindow(linkGeneration);
  // §7.5: the link owns the generation, the gate and the shared `s`; a lane
  // wired to it only ever resets its own window, revision and queue.
  // F11: the link-bound lane is fenced by its own generation-bound
  // capability; allocation happens only inside dispatcher admission.
  const boundCapability = link === undefined
    ? undefined
    : link.issueCapability({ purpose: 'credit-lane', direction: linkDirectionOf(options.direction), channel: ch });
  const operations = link?.operations();
  const boundGeneration = link === undefined ? undefined : link.generation();
  const standaloneSequencer = options.sSequencer as TrunkSequencePort;
  const standaloneGate = options.activationGate;
  const active = (): boolean => (link === undefined || boundCapability === undefined
    ? (standaloneGate as TrunkActivationPredicate).assertOpen().ok
    : boundCapability.assertOpen().ok);
  let refusal: TrunkCreditLaneRefusal | null = null;
  let admitting = false;
  const queue: QueuedRecord[] = [];
  const resetLane = (nextGeneration: number): void => {
    linkGeneration = nextGeneration;
    creditRevision = 1;
    window = createWindow(linkGeneration);
    refusal = null;
    queue.length = 0;
  };
  // §7.5 / I8: a lane never subscribes to the link's generation change. The
  // owner installs a fresh lane per generation; a lane of a previous
  // generation keeps failing closed through its stale capability instead of
  // being called back during the transition. Lot D moves the ledger under the
  // owner's channel table.

  return {
    push(nodeId: string, record: Record<string, unknown>): void {
      if (admitting) throw new RangeError('credit admission in progress');
      if (link !== undefined && boundGeneration !== link.generation()) return;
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
      if (admitting) return null;
      refusal = null;
      // F11: a previous-generation lane whose replacement link is active
      // fails closed loudly instead of pulling onto the new generation.
      if (
        link !== undefined
        && boundGeneration !== link.generation()
        && queue.length > 0
        && link.assertActive().ok
      ) {
        throw new RangeError('trunk capability belongs to a previous generation (§1.2)');
      }
      // §7.2: until state.active only sync and connection maintenance may
      // cross. The lane pauses without consuming the head record, stamping
      // a catSeq or taking an s, so activation alone releases the queue.
      if (!active()) {
        refusal = { code: 'sync-state-invalid' };
        return null;
      }
      const head = queue[0];
      if (!head) return null;
      if (operations !== undefined && boundCapability !== undefined) {
        admitting = true;
        try {
          let candidate: Record<string, unknown>;
          try {
            candidate = structuredClone({ ...head.record, s: boundCapability.peek() });
          } catch {
            refusal = { code: 'invalid_record' };
            queue.shift();
            return null;
          }
          if (ch === 1) candidate.catSeq = window.nextSequence();
          // F11/N2/I11: credit is accounted to the authoritative identity —
          // the catalogue record's nodeId on ch = 1, the current terminal
          // binding's node on ch >= 2 — never the queued head's node claim.
          const accountingNodeId = ch === 1
            ? (typeof candidate.nodeId === 'string' ? candidate.nodeId : null)
            : (link?.binding(ch)?.nodeId ?? null);
          if (accountingNodeId === null || accountingNodeId !== head.nodeId) {
            refusal = { code: accountingNodeId === null ? 'invalid_record' : 'invalid_node_id' };
            queue.shift();
            return null;
          }
          const bytes = ch >= 2 && typeof candidate.dataB64 === 'string'
            ? Buffer.from(candidate.dataB64, 'base64').byteLength
            : jcsBytes(candidate);
          const quoted = window.previewSend(accountingNodeId, bytes);
          if (!quoted.ok) {
            if (quoted.reason !== 'credit_exhausted') {
              refusal = { code: quoted.reason };
              queue.shift();
            }
            return null;
          }
          const admitted = operations.dispatchOutbound(boundCapability, candidate);
          if (!admitted.ok) {
            if (admitted.code !== 'outbound-queue-full') {
              refusal = { code: 'invalid_record' };
              queue.shift();
            }
            return null;
          }
          // The final send result is authoritative: the admitting fence
          // makes window mutation between preview and commit impossible,
          // so a divergence is a loud invariant failure, never a silent
          // success under previewed numbers (N2).
          const sent = window.send(accountingNodeId, bytes);
          if (!sent.ok || sent.seq !== quoted.seq || sent.cumulativeBytes !== quoted.cumulativeBytes) {
            throw new RangeError('credit commit diverged from its preview (§7.4)');
          }
          queue.shift();
          return {
            record: admitted.record,
            catSeq: sent.seq,
            s: admitted.s,
            cumulativeBytes: sent.cumulativeBytes,
          };
        } finally {
          admitting = false;
        }
      }
      // F11/N2/I11: account to the authoritative identity. On ch = 1 that
      // is the record's own nodeId; a standalone terminal lane has no
      // binding table and term.out carries no nodeId, so the queued node
      // is its only identity source. A mismatch refuses before any spend.
      const accountingNodeId = ch === 1
        ? (typeof head.record.nodeId === 'string' ? head.record.nodeId : null)
        : head.nodeId;
      if (accountingNodeId === null || accountingNodeId !== head.nodeId) {
        refusal = { code: accountingNodeId === null ? 'invalid_record' : 'invalid_node_id' };
        queue.shift();
        return null;
      }
      // Preview the stamped prospective record before spending anything:
      // a refusal (oversize, exhausted or schema-invalid) conserves both
      // the credit ordinal and the standalone `s` (abc3).
      let candidate: Record<string, unknown>;
      try {
        candidate = structuredClone({ ...head.record, s: standaloneSequencer.peek() });
      } catch {
        refusal = { code: 'invalid_record' };
        queue.shift();
        return null;
      }
      if (ch === 1) candidate.catSeq = window.nextSequence();
      const bytes = ch >= 2 && typeof candidate.dataB64 === 'string'
        ? Buffer.from(candidate.dataB64, 'base64').byteLength
        : jcsBytes(candidate);
      const quoted = window.previewSend(accountingNodeId, bytes);
      if (!quoted.ok) {
        if (quoted.reason === 'credit_exhausted') return null; // paused; record stays queued
        // Typed refusal instead of throwing: an oversize (or badly keyed)
        // record can never cross, so it leaves the queue and the caller
        // reads the refusal from pullRefusal().
        refusal = { code: quoted.reason };
        queue.shift();
        return null;
      }
      if (!validateTrunkRecord(candidate).ok) {
        refusal = { code: 'invalid_record' };
        queue.shift();
        return null;
      }
      const result = window.send(accountingNodeId, bytes);
      if (!result.ok || result.seq !== quoted.seq || result.cumulativeBytes !== quoted.cumulativeBytes) {
        throw new RangeError('credit commit diverged from its preview (§7.4)');
      }
      // catSeq is a ch = 1 catalogue field only (§7.2): the closed
      // schemas refuse it as an unknown field on every other record, so
      // a ch >= 2 lane stamps only the window ordinal into its result.
      if (ch === 1) head.record.catSeq = result.seq;
      head.record.s = standaloneSequencer.next();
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
      if (admitting || (link !== undefined && !boundCapability?.assertOpen().ok)) return 'relay_frame_conflict';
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
      // §7.5: the generation transition is the link owner's act. Resetting
      // the shared sequencer and gate from one lane would rewind `s` under
      // its siblings and could close an already reactivated generation.
      if (link !== undefined) {
        throw new TypeError('trunk credit lane generation transitions belong to the trunk link (§7.5)');
      }
      if (!Number.isSafeInteger(nextGeneration) || nextGeneration < 1) {
        throw new RangeError('trunk credit lane generation is a positive safe integer (§7.5)');
      }
      resetLane(nextGeneration);
    },
  };
}
