// S1b durable writer-fence lanes on SQLite (plan/09, L3b-S lot S1b).
// A fence lane is the durable record of one owner's writer epoch and
// host-clock lease inside a scope. The lanes persist inside the scope's
// cm_scopes row (see journal.ts for the envelope), so a rotated epoch, its
// lease and the owning incarnation survive close and reopen, and a stale
// writer is refused against the restored lane.

import { isDecimalCounter, type WriterFence } from '../contracts.js';
import { StorageInvalidCommandError } from '../errors.js';

/** One durable fence lane: the fence value, its owning principal and the
 * optional host-clock lease. */
export interface DurableLaneFence {
  readonly fenceId: string;
  readonly value: WriterFence;
  readonly ownerId: string;
  readonly expiresAt: string | null;
}

/** A lane is current for a writer only at the exact epoch, for the lane's
 * owner, while the lease has not expired. */
export const fenceLaneIsCurrent = (
  lane: DurableLaneFence,
  fence: WriterFence,
  ownerId: string,
  nowIso: string,
): boolean =>
  lane.value.fenceId === fence.fenceId &&
  lane.value.epoch === fence.epoch &&
  lane.ownerId === ownerId &&
  (lane.expiresAt === null || Date.parse(lane.expiresAt) > Date.parse(nowIso));

/** Commit-time integrity of the durable lane set: every fence epoch is a
 * decimal counter on its own lane, and every journal lane points at an
 * existing fence lane owned by the same principal. Checked inside the
 * persist transaction, before COMMIT. */
export const assertLaneIntegrity = (lanes: {
  readonly fences: readonly DurableLaneFence[];
  readonly journalLanes: Readonly<Record<string, string>>;
}): void => {
  for (const lane of lanes.fences) {
    if (lane.value.fenceId !== lane.fenceId || !isDecimalCounter(lane.value.epoch)) {
      throw new StorageInvalidCommandError('durable fence lane requires a decimal epoch and a matching fenceId');
    }
  }
  for (const [ownerId, fenceId] of Object.entries(lanes.journalLanes)) {
    const lane = lanes.fences.find((entry) => entry.fenceId === fenceId);
    if (!lane) throw new StorageInvalidCommandError('durable journal lane points at a missing fence lane');
    if (lane.ownerId !== ownerId) throw new StorageInvalidCommandError('durable journal lane owner mismatch');
  }
};
