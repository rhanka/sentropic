import { remoteMounts } from '../ports/remote.ts';
import type { TrunkUpgradePort } from '../ports/remote.ts';
import { placementOf, type Placement } from './placement.ts';

const MAX_ROWS = 512;
const MAX_PARTS = 32;
const MAX_ENTRIES = 16;
const MAX_RECORD_BYTES = 8192;
const MAX_SNAPSHOT_BYTES = 256 * 1024;

export interface CatalogueAttachment {
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
}

// The adapter presents rows already joined by the agent and validated by the trunk codec.
export interface CatalogueRow extends Placement {
  readonly sid: string;
  readonly operable: boolean;
  readonly workStatus: string;
  readonly cliHost?: string;
  readonly name?: string;
  readonly workspaceId?: string;
  readonly workspaceName?: string;
  readonly workspaceLabel?: string;
  readonly startedAt?: string;
  readonly lastHeartbeat?: string;
  readonly terminalHost?: string;
  readonly instanceId?: string;
  readonly instanceStatus?: 'live' | 'revoked';
  /**
   * The agent's own opt-out hint for this session. Carried through the read
   * model unchanged: authority stays the `(sid, generation, incarnation,
   * shareRevision)` opt-in, so this flag never rewrites `operable`.
   */
  readonly excluded?: boolean;
  /**
   * MONDAY.md r3 §4.3.4 — the instance identity an opt-in is bound to. A `sid`
   * alone is not enough: `(sid, generation, incarnation)` names one process, so
   * a restarted CLI behind the same `sid` is `stale`, never the opted-in one.
   */
  readonly generation?: number | string;
  readonly incarnation?: string;
  /**
   * r4 §4.3.4 — the fresh opaque `shareRevision` of the current opt-in
   * (128-bit base64url, regenerated on each successful `h2a remote on`). An old
   * queued frame, channel or lease carrying a previous revision is never valid
   * again for this session incarnation.
   */
  readonly shareRevision?: string;
}

interface CatalogueEnvelope {
  readonly v: 1;
  readonly ch: 1;
  readonly s: number;
  readonly catSeq: number;
  readonly nodeId: string;
}

type SnapshotPart = CatalogueEnvelope & {
  readonly t: 'cat.snapshot.part';
  readonly snapId: string;
  readonly part: number;
  readonly rows: readonly CatalogueRow[];
};

type SnapshotEnd = CatalogueEnvelope & {
  readonly t: 'cat.snapshot.end';
  readonly snapId: string;
  readonly partCount: number;
  readonly totalRows: number;
  readonly truncatedRows: number;
  /** Broker-to-browser only: the node is known but its link is gone. */
  readonly offline?: boolean;
};

type CatalogueDelta = CatalogueEnvelope & {
  readonly t: 'cat.delta';
  readonly upserts: readonly CatalogueRow[];
  readonly removes: readonly string[];
};

export type CatalogueRecord = SnapshotPart | SnapshotEnd | CatalogueDelta;

export interface CatalogueSlice {
  readonly rows: readonly CatalogueRow[];
  readonly truncatedRows: number;
  /** Broker-internal: this slice stands for a node whose link is gone. */
  readonly offline?: boolean;
}

type ReceiveResult =
  | { readonly kind: 'staged' }
  | { readonly kind: 'published'; readonly omissionChanged?: number }
  | { readonly kind: 'protocol-error' };

export interface CatalogueLink {
  // Supply the codec's exact JCS byte count, excluding the length prefix.
  // The adapter checks link-wide s and closes on a protocol-error result.
  receive(record: CatalogueRecord, encodedBytes: number): ReceiveResult;
  disconnect(): void;
}

export interface CatalogueTrunkServer {
  onAdmitted(attachment: CatalogueAttachment): CatalogueLink;
}

interface AttachmentState {
  slice?: CatalogueSlice;
  disconnect?: () => void;
  /** Am5: drop the staged snapshot and require a fresh one. */
  invalidate?: () => void;
}

interface StagedSnapshot {
  readonly id: string;
  partCount: number;
  encodedBytes: number;
  readonly rows: CatalogueRow[];
}

function attachmentKey(attachment: CatalogueAttachment): string {
  const { meshId, tenantId, userId, enrolmentRef, nodeId } = attachment;
  return JSON.stringify([meshId, tenantId, userId, enrolmentRef, nodeId]);
}

function copyRow(row: CatalogueRow): CatalogueRow {
  return Object.freeze({
    sid: row.sid,
    operable: row.operable,
    workStatus: row.workStatus,
    cliHost: row.cliHost,
    name: row.name,
    // Copy workspaceId verbatim for site-side verification against the Cluster Mesh identity stores.
    // A malformed id becomes the empty id, which is refused: it must stay distinct
    // from an absent one. Never accept a workstation-supplied workspaceName.
    ...(row.workspaceId === undefined ? {} : { workspaceId: typeof row.workspaceId === 'string' ? row.workspaceId : '' }),
    workspaceLabel: row.workspaceLabel,
    startedAt: row.startedAt,
    lastHeartbeat: row.lastHeartbeat,
    terminalHost: row.terminalHost,
    instanceId: row.instanceId,
    instanceStatus: row.instanceStatus,
    excluded: row.excluded,
    generation: row.generation,
    incarnation: row.incarnation,
    shareRevision: row.shareRevision,
    ...placementOf(row),
  });
}

function appendPart(stage: StagedSnapshot, part: SnapshotPart, bytes: number): boolean {
  if (
    part.snapId !== stage.id || part.part !== stage.partCount || stage.partCount >= MAX_PARTS ||
    part.rows.length < 1 || part.rows.length > MAX_ENTRIES ||
    stage.rows.length + part.rows.length > MAX_ROWS ||
    stage.encodedBytes + bytes > MAX_SNAPSHOT_BYTES
  ) return false;

  for (const row of part.rows) {
    const previous = stage.rows.at(-1);
    if (previous && row.sid <= previous.sid) return false;
    stage.rows.push(copyRow(row));
  }
  stage.partCount += 1;
  stage.encodedBytes += bytes;
  return true;
}

function completeSnapshot(stage: StagedSnapshot, end: SnapshotEnd, bytes: number): boolean {
  return end.snapId === stage.id &&
    end.partCount === stage.partCount &&
    end.totalRows === stage.rows.length &&
    Number.isSafeInteger(end.truncatedRows) && end.truncatedRows >= 0 &&
    (end.truncatedRows === 0 || end.totalRows === MAX_ROWS) &&
    stage.encodedBytes + bytes <= MAX_SNAPSHOT_BYTES;
}

function applyDelta(slice: CatalogueSlice, delta: CatalogueDelta): CatalogueRow[] | undefined {
  if (delta.upserts.length + delta.removes.length > MAX_ENTRIES) return undefined;
  if (slice.truncatedRows > 0 && delta.removes.length > 0) return undefined;

  const rows = new Map(slice.rows.map((row) => [row.sid, row]));
  const changed = new Set<string>();
  for (const sid of delta.removes) {
    if (!rows.delete(sid)) return undefined;
    changed.add(sid);
  }
  for (const row of delta.upserts) {
    if (changed.has(row.sid) || (slice.truncatedRows > 0 && !rows.has(row.sid))) return undefined;
    changed.add(row.sid);
    rows.set(row.sid, copyRow(row));
  }
  if (rows.size > MAX_ROWS) return undefined;
  return [...rows.values()].sort((left, right) => {
    if (left.sid === right.sid) return 0;
    return left.sid < right.sid ? -1 : 1;
  });
}

export class CatalogueReadModel {
  readonly #attachments = new Map<string, AttachmentState>();

  installTrunk(trunk: TrunkUpgradePort<CatalogueTrunkServer>): void {
    trunk.install({ onAdmitted: (attachment) => this.#attach(attachment) }, remoteMounts.trunk);
  }

  read(attachment: CatalogueAttachment): CatalogueSlice | undefined {
    return this.#attachments.get(attachmentKey(attachment))?.slice;
  }

  /**
   * Amendment 5 (cond5 row 12): the producer reported a failure of the whole
   * catalogue, so its installed slice is no longer authoritative. Clear it and
   * require a fresh snapshot; the attachment survives so the next part of a new
   * snapshot is accepted on the same link.
   */
  invalidate(attachment: CatalogueAttachment): void {
    const state = this.#attachments.get(attachmentKey(attachment));
    if (!state) return;
    state.slice = undefined;
    state.invalidate?.();
  }

  removeAttachment(attachment: CatalogueAttachment): void {
    const key = attachmentKey(attachment);
    const state = this.#attachments.get(key);
    if (!state) return;
    state.disconnect?.();
    state.slice = undefined;
    this.#attachments.delete(key);
  }

  #attach(attachment: CatalogueAttachment): CatalogueLink {
    const key = attachmentKey(attachment);
    const { nodeId } = attachment;
    const state = this.#attachments.get(key) ?? {};
    state.disconnect?.();
    this.#attachments.set(key, state);

    let lastCatSeq = 0;
    let staged: StagedSnapshot | undefined;
    let hasSnapshot = false;

    // Amendment 5: the producer errored, so the next snapshot is the first one
    // this link may install — everything staged before the error is discarded.
    const invalidate = (): void => {
      staged = undefined;
      hasSnapshot = false;
    };
    const disconnect = (): void => {
      staged = undefined;
      if (state.disconnect !== disconnect) return;
      state.disconnect = undefined;
      state.invalidate = undefined;
      if (!state.slice) this.#attachments.delete(key);
    };
    function refuse(): ReceiveResult {
      disconnect();
      return { kind: 'protocol-error' };
    }
    function publish(rows: CatalogueRow[], truncatedRows: number): ReceiveResult {
      const previous = state.slice?.truncatedRows ?? 0;
      state.slice = Object.freeze({ rows: Object.freeze(rows), truncatedRows });
      return previous === truncatedRows
        ? { kind: 'published' }
        : { kind: 'published', omissionChanged: truncatedRows };
    }

    state.disconnect = disconnect;
    state.invalidate = invalidate;
    return {
      receive(record, encodedBytes) {
        if (
          state.disconnect !== disconnect || record.ch !== 1 || record.v !== 1 ||
          record.nodeId !== nodeId || !Number.isSafeInteger(record.catSeq) ||
          record.catSeq !== lastCatSeq + 1 || !Number.isSafeInteger(encodedBytes) ||
          encodedBytes < 1 || encodedBytes > MAX_RECORD_BYTES
        ) return refuse();
        lastCatSeq = record.catSeq;

        switch (record.t) {
          case 'cat.snapshot.part':
            staged ??= { id: record.snapId, partCount: 0, encodedBytes: 0, rows: [] };
            return appendPart(staged, record, encodedBytes) ? { kind: 'staged' } : refuse();
          case 'cat.snapshot.end': {
            const snapshot = staged ?? { id: record.snapId, partCount: 0, encodedBytes: 0, rows: [] };
            if (!completeSnapshot(snapshot, record, encodedBytes)) return refuse();
            staged = undefined;
            hasSnapshot = true;
            return publish(snapshot.rows, record.truncatedRows);
          }
          case 'cat.delta': {
            if (staged || !hasSnapshot || !state.slice) return refuse();
            const rows = applyDelta(state.slice, record);
            return rows ? publish(rows, state.slice.truncatedRows) : refuse();
          }
          default:
            return refuse();
        }
      },
      disconnect,
    };
  }
}
