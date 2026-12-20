import { sameFence } from './drain-fence-operation.js';
import { duration, type ResolvedMessagingOptions } from './local-support.js';
import type {
  NativeDrainAcquireResult,
  NativeDrainCoordinatorPort,
  NativeDrainCursor,
  NativeDrainFence,
} from './native-drain-contracts.js';
import type { MessagingSqlRunner, MessagingSqlSession } from './durable-contracts.js';
import { asNumber } from './durable-sql-decoders.js';

export interface DurableDrainRow {
  readonly generation: number;
  readonly fence?: NativeDrainFence;
  readonly cursor: NativeDrainCursor | null;
  readonly sourceEpoch?: string;
}

export const readDurableDrain = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  sourceId: string,
): Promise<DurableDrainRow | null> => {
  const row = (await s.execute({
    text: `SELECT "generation","fence_json","cursor_json","source_epoch"
      FROM ${r.table('cm_msg_drains')} WHERE "source_id" = $1`,
    values: [sourceId],
  })).rows[0];
  if (!row) return null;
  return {
    generation: asNumber(row['generation']),
    ...(row['fence_json'] == null
      ? {} : { fence: JSON.parse(String(row['fence_json'])) as NativeDrainFence }),
    cursor: row['cursor_json'] == null
      ? null : (JSON.parse(String(row['cursor_json'])) as NativeDrainCursor),
    ...(row['source_epoch'] == null ? {} : { sourceEpoch: String(row['source_epoch']) }),
  };
};

export class DurableDrainFenceOps {
  constructor(
    private readonly runner: MessagingSqlRunner,
    private readonly options: ResolvedMessagingOptions,
  ) {}

  private nowMs(): number | null {
    const value = this.options.now().getTime();
    return Number.isFinite(value) ? value : null;
  }

  async acquire(
    input: Parameters<NativeDrainCoordinatorPort['acquire']>[0],
  ): Promise<NativeDrainAcquireResult> {
    const leaseMs = duration(input.leaseMs, input.leaseMs, this.options.maxDrainLeaseMs);
    if (!input.sourceId || !input.workerId || leaseMs === null) {
      return { ok: false, reason: 'unavailable' };
    }
    return this.runner.run(false, async (s) => {
      const nowMs = this.nowMs();
      if (nowMs === null) return { ok: false, reason: 'unavailable' } as const;
      const drain = await readDurableDrain(this.runner, s, input.sourceId);
      if (drain?.fence && Date.parse(drain.fence.expiresAt) > nowMs) {
        return { ok: false, reason: 'lease_held' } as const;
      }
      const generation = (drain?.generation ?? 0) + 1;
      if (!Number.isSafeInteger(generation)) return { ok: false, reason: 'unavailable' } as const;
      const leaseId = this.options.id('drain-lease');
      if (!leaseId) return { ok: false, reason: 'unavailable' } as const;
      const collision = (await s.execute({
        text: `SELECT 1 AS ok FROM ${this.runner.table('cm_msg_drains')} WHERE "fence_lease_id" = $1 LIMIT 1`,
        values: [leaseId],
      })).rows[0];
      if (collision) {
        return { ok: false, reason: 'unavailable' } as const;
      }
      const fence: NativeDrainFence = {
        sourceId: input.sourceId, workerId: input.workerId, generation, leaseId,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + leaseMs).toISOString(),
      };
      const cursor = drain?.cursor ?? null;
      await s.execute({
        text: `INSERT INTO ${this.runner.table('cm_msg_drains')}
          ("source_id","generation","fence_json","fence_lease_id","cursor_json","source_epoch")
          VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT ("source_id") DO UPDATE SET
            "generation" = EXCLUDED."generation",
            "fence_json" = EXCLUDED."fence_json",
            "fence_lease_id" = EXCLUDED."fence_lease_id"`,
        values: [input.sourceId, generation, JSON.stringify(fence), leaseId,
          cursor === null ? null : JSON.stringify(cursor), drain?.sourceEpoch ?? null],
      });
      return { ok: true, fence, cursor } as const;
    });
  }

  async renew(
    input: Parameters<NativeDrainCoordinatorPort['renew']>[0],
  ): Promise<NativeDrainFence | null> {
    const leaseMs = duration(input.leaseMs, input.leaseMs, this.options.maxDrainLeaseMs);
    if (leaseMs === null) return null;
    return this.runner.run(false, async (s) => {
      const nowMs = this.nowMs();
      const drain = await readDurableDrain(this.runner, s, input.fence.sourceId);
      if (nowMs === null || !drain?.fence || !sameFence(drain.fence, input.fence)
        || Date.parse(drain.fence.expiresAt) <= nowMs) return null;
      const renewed: NativeDrainFence = {
        ...drain.fence, expiresAt: new Date(nowMs + leaseMs).toISOString(),
      };
      await s.execute({
        text: `UPDATE ${this.runner.table('cm_msg_drains')} SET "fence_json" = $2 WHERE "source_id" = $1`,
        values: [input.fence.sourceId, JSON.stringify(renewed)],
      });
      return renewed;
    });
  }

  async release(
    input: Parameters<NativeDrainCoordinatorPort['release']>[0],
  ): Promise<boolean> {
    return this.runner.run(false, async (s) => {
      const drain = await readDurableDrain(this.runner, s, input.fence.sourceId);
      if (!drain?.fence || !sameFence(drain.fence, input.fence)) return false;
      await s.execute({
        text: `UPDATE ${this.runner.table('cm_msg_drains')} SET "fence_json" = NULL, "fence_lease_id" = NULL WHERE "source_id" = $1`,
        values: [input.fence.sourceId],
      });
      return true;
    });
  }
}
