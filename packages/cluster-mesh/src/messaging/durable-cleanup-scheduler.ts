import {
  DEFAULT_CLEANUP_BATCH_SIZE,
  DEFAULT_CLEANUP_INTERVAL_MS,
  type MessagingSqlRunner,
  type MessagingSqlSession,
} from './durable-contracts.js';
import { cleanupDurableState, type CleanupDurableResult } from './durable-sql-cleanup.js';

export class DurableCleanupScheduler {
  private lastRunMs: number | null = null;
  readonly batchSize: number;
  readonly intervalMs: number;

  constructor(batchSize = DEFAULT_CLEANUP_BATCH_SIZE, intervalMs = DEFAULT_CLEANUP_INTERVAL_MS) {
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw new RangeError('Invalid durable messaging cleanupBatchSize');
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
      throw new RangeError('Invalid durable messaging cleanupIntervalMs');
    }
    this.batchSize = batchSize;
    this.intervalMs = intervalMs;
  }

  isDue(nowMs: number): boolean {
    if (this.lastRunMs === null || this.intervalMs === 0) return true;
    return nowMs < this.lastRunMs || nowMs - this.lastRunMs >= this.intervalMs;
  }

  async maybeRun(
    r: MessagingSqlRunner,
    s: MessagingSqlSession,
    nowMs: number,
    ttlMs: number,
    force = false,
  ): Promise<CleanupDurableResult | null> {
    if (!force && !this.isDue(nowMs)) return null;
    const result = await cleanupDurableState(r, s, nowMs, ttlMs, { limit: this.batchSize });
    this.lastRunMs = nowMs;
    return result;
  }
}
