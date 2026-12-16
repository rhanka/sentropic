// Row 16 (S2g) — Coordinated single-writer aged/weighted scheduler on SQLite
// (SPEC_L3A §12.2 Rule 7.5, §14.1). Ensures one coordinated writer per module
// SQLite database: admitted hot work is prioritized without starving aged
// historical backfill, and queue occupancy stays bounded.

import { AsyncLocalStorage } from 'node:async_hooks';
import { StorageCapacityExceededError, StorageInvalidCommandError } from '../errors.js';

export type SqliteWriterLane = 'hot' | 'historical';

export interface SqliteWriterSchedulerOptions {
  /** Maximum consecutive hot dispatches while historical work is waiting. Defaults to 3. */
  readonly maxConsecutiveHot?: number;
  /** Maximum consecutive aged-historical dispatches while hot work is waiting. Defaults to 1. */
  readonly maxConsecutiveHistorical?: number;
  /** Maximum queued pending tasks across both lanes. Defaults to 256. */
  readonly maxQueueDepth?: number;
  /** Maximum wait age (ms) after which oldest historical work takes precedence. Defaults to 2000. */
  readonly historicalAgeThresholdMs?: number;
  /** Optional clock for aging calculation. */
  readonly nowMs?: () => number;
}

export interface SqliteScheduleOptions {
  /** End-to-end deadline (ms from schedule call). Rejected if elapsed exceeds deadline before admission. */
  readonly deadlineMs?: number;
  readonly deadlineMessage?: string;
}

export interface SqliteSchedulerMetrics {
  readonly active: number;
  readonly maxConcurrentActive: number;
  readonly hotQueued: number;
  readonly historicalQueued: number;
  readonly hotCompleted: number;
  readonly historicalCompleted: number;
}

interface QueuedTask {
  readonly lane: SqliteWriterLane;
  readonly enqueuedAt: number;
  readonly deadlineAtMs?: number;
  readonly deadlineMessage?: string;
  readonly rejectDeadline: (error: Error) => void;
  readonly run: () => Promise<void>;
}

export class SqliteWriterScheduler {
  private readonly maxConsecutiveHot: number;
  private readonly maxConsecutiveHistorical: number;
  private readonly maxQueueDepth: number;
  private readonly historicalAgeThresholdMs: number;
  private readonly nowMs: () => number;
  private readonly hotQueue: QueuedTask[] = [];
  private readonly historicalQueue: QueuedTask[] = [];
  private readonly activeContext = new AsyncLocalStorage<{ readonly owner: symbol }>();
  private readonly token = Symbol('sqlite-writer-scheduler');

  private active = 0;
  private maxConcurrentActive = 0;
  private hotStreak = 0;
  private historicalStreak = 0;
  private hotCompleted = 0;
  private historicalCompleted = 0;

  constructor(options: SqliteWriterSchedulerOptions = {}) {
    const maxConsecutiveHot = options.maxConsecutiveHot ?? 3;
    const maxConsecutiveHistorical = options.maxConsecutiveHistorical ?? 1;
    const maxQueueDepth = options.maxQueueDepth ?? 256;
    const historicalAgeThresholdMs = options.historicalAgeThresholdMs ?? 2_000;
    if (!Number.isSafeInteger(maxConsecutiveHot) || maxConsecutiveHot <= 0) {
      throw new StorageInvalidCommandError('invalid scheduler maxConsecutiveHot');
    }
    if (!Number.isSafeInteger(maxConsecutiveHistorical) || maxConsecutiveHistorical <= 0) {
      throw new StorageInvalidCommandError('invalid scheduler maxConsecutiveHistorical');
    }
    if (!Number.isSafeInteger(maxQueueDepth) || maxQueueDepth <= 0) {
      throw new StorageInvalidCommandError('invalid scheduler maxQueueDepth');
    }
    if (!Number.isSafeInteger(historicalAgeThresholdMs) || historicalAgeThresholdMs < 0) {
      throw new StorageInvalidCommandError('invalid scheduler historicalAgeThresholdMs');
    }
    this.maxConsecutiveHot = maxConsecutiveHot;
    this.maxConsecutiveHistorical = maxConsecutiveHistorical;
    this.maxQueueDepth = maxQueueDepth;
    this.historicalAgeThresholdMs = historicalAgeThresholdMs;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  currentTimeMs(): number {
    return this.nowMs();
  }

  metrics(): SqliteSchedulerMetrics {
    return Object.freeze({
      active: this.active,
      maxConcurrentActive: this.maxConcurrentActive,
      hotQueued: this.hotQueue.length,
      historicalQueued: this.historicalQueue.length,
      hotCompleted: this.hotCompleted,
      historicalCompleted: this.historicalCompleted,
    });
  }

  schedule<T>(lane: SqliteWriterLane, work: () => Promise<T>, options: SqliteScheduleOptions = {}): Promise<T> {
    if (lane !== 'hot' && lane !== 'historical') {
      return Promise.reject(new StorageInvalidCommandError(`unknown scheduler lane: ${String(lane)}`));
    }
    if (options.deadlineMs !== undefined && (!Number.isFinite(options.deadlineMs) || options.deadlineMs < 0)) {
      return Promise.reject(new StorageInvalidCommandError('invalid scheduler deadlineMs'));
    }
    // Re-entrant nested calls within the already-admitted writer execute directly
    // without re-queuing (prevents deadlock while keeping maxConcurrentActive === 1).
    if (this.activeContext.getStore()?.owner === this.token) {
      return work();
    }
    this.#evictExpired();
    if (this.active === 0 && this.hotQueue.length === 0 && this.historicalQueue.length === 0) {
      return this.#runNow(lane, work);
    }
    if (this.hotQueue.length + this.historicalQueue.length >= this.maxQueueDepth) {
      return Promise.reject(new StorageCapacityExceededError('sqlite writer scheduler queue is full'));
    }
    const enqueuedAt = this.nowMs();
    const deadlineAtMs = options.deadlineMs !== undefined ? enqueuedAt + options.deadlineMs : undefined;
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask = {
        lane,
        enqueuedAt,
        deadlineAtMs,
        deadlineMessage: options.deadlineMessage,
        rejectDeadline: reject,
        run: async () => {
          try {
            resolve(await this.#executeInsideContext(work));
          } catch (error) {
            reject(error);
          }
        },
      };
      if (lane === 'hot') this.hotQueue.push(task);
      else this.historicalQueue.push(task);
    });
  }

  #evictExpiredQueue(queue: QueuedTask[], now: number): void {
    let writeIdx = 0;
    for (let i = 0; i < queue.length; i += 1) {
      const task = queue[i]!;
      if (task.deadlineAtMs !== undefined && now > task.deadlineAtMs) {
        task.rejectDeadline(new StorageCapacityExceededError(task.deadlineMessage ?? 'sqlite writer scheduler deadline exceeded'));
      } else {
        queue[writeIdx] = task;
        writeIdx += 1;
      }
    }
    queue.length = writeIdx;
  }

  #evictExpired(): void {
    const now = this.nowMs();
    this.#evictExpiredQueue(this.hotQueue, now);
    this.#evictExpiredQueue(this.historicalQueue, now);
  }

  async #executeInsideContext<T>(work: () => Promise<T>): Promise<T> {
    return this.activeContext.run({ owner: this.token }, work);
  }

  async #runNow<T>(lane: SqliteWriterLane, work: () => Promise<T>): Promise<T> {
    this.active += 1;
    if (this.active > this.maxConcurrentActive) this.maxConcurrentActive = this.active;
    try {
      return await this.#executeInsideContext(work);
    } finally {
      this.#finish(lane);
    }
  }

  #finish(lane: SqliteWriterLane): void {
    if (lane === 'hot') {
      this.hotCompleted += 1;
      this.historicalStreak = 0;
      if (this.historicalQueue.length > 0) this.hotStreak += 1;
      else this.hotStreak = 0;
    } else {
      this.historicalCompleted += 1;
      this.hotStreak = 0;
      if (this.hotQueue.length > 0) this.historicalStreak += 1;
      else this.historicalStreak = 0;
    }
    this.active -= 1;
    this.#drainNext();
  }

  #pickNext(): QueuedTask | undefined {
    this.#evictExpired();
    const hasHot = this.hotQueue.length > 0;
    const hasHist = this.historicalQueue.length > 0;
    if (!hasHot && !hasHist) return undefined;
    if (!hasHot) return this.historicalQueue.shift();
    if (!hasHist) return this.hotQueue.shift();

    // Bounded displacement in both directions:
    // - After maxConsecutiveHistorical aged/waiting historical tasks while hot waits, hot MUST run.
    // - After maxConsecutiveHot hot tasks while historical waits, historical MUST run.
    if (this.historicalStreak >= this.maxConsecutiveHistorical) {
      return this.hotQueue.shift();
    }
    const oldestHist = this.historicalQueue[0]!;
    const histAged = this.nowMs() - oldestHist.enqueuedAt >= this.historicalAgeThresholdMs;
    if (this.hotStreak >= this.maxConsecutiveHot || histAged) {
      return this.historicalQueue.shift();
    }
    return this.hotQueue.shift();
  }

  #drainNext(): void {
    if (this.active > 0) return;
    const next = this.#pickNext();
    if (!next) return;
    this.active += 1;
    if (this.active > this.maxConcurrentActive) this.maxConcurrentActive = this.active;
    void next.run().finally(() => {
      this.#finish(next.lane);
    });
  }
}
