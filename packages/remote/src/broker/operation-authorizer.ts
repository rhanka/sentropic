import { randomUUID } from 'node:crypto';
import type { BrokerAudit, BrokerEvent, BrokerReceiptMeta } from '../audit/broker.ts';
import type { BrokerClock } from './protocol.ts';

/**
 * Deterministic server-side allowlist for `origin: 'terminal-reply'` (SPEC §8.5 / S4).
 * Blocks OSC 52 clipboard exfiltration, DCS, APC, PM, and arbitrary text injection.
 */
const ALLOWED_TERMINAL_REPLY_PATTERNS: readonly RegExp[] = [
  /^\x1b\[\d{1,5};\d{1,5}R$/u, // CPR (Cursor Position Report)
  /^\x1b\[[?>=]?[\d;]{0,32}c$/u, // DA1 / DA2 / DA3 (Device Attributes)
  /^\x1b\[\d{1,5}n$/u, // DSR (Device Status Report)
  /^\x1b\[\??\d{1,5};\d{1,2}\$y$/u, // DECRPM (Mode Report)
  /^\x1b\[\d{1,5};\d{1,5};\d{1,5}t$/u, // XTWINOPS report
  /^\x1b\]1[012];rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}(?:\x07|\x1b\\)$/u, // OSC 10/11/12 color reply
];

export function isAllowedTerminalReply(rawBytes: Uint8Array): boolean {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > 128) return false;
  for (const byte of rawBytes) {
    if (byte === 0) return false;
  }
  const text = Buffer.from(rawBytes).toString('utf8');
  // Explicitly refuse OSC 52, DCS (\x1bP), APC (\x1b_), PM (\x1b^).
  if (text.includes('\x1b]52;') || text.includes('\x1bP') || text.includes('\x1b_') || text.includes('\x1b^')) {
    return false;
  }
  return ALLOWED_TERMINAL_REPLY_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Per-channel token bucket enforcing `<= 10/s`, burst `20` on `origin: 'terminal-reply'` (S4).
 */
export class TerminalReplyRateLimiter {
  readonly #ratePerSec: number;
  readonly #burst: number;
  readonly #buckets = new Map<string, { tokens: number; updatedAtMs: number }>();

  constructor(options: { readonly ratePerSec?: number; readonly burst?: number } = {}) {
    this.#ratePerSec = options.ratePerSec ?? 10;
    this.#burst = options.burst ?? 20;
  }

  allow(key: string, nowMs: number): boolean {
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.#burst, updatedAtMs: nowMs };
      this.#buckets.set(key, bucket);
    } else if (nowMs > bucket.updatedAtMs) {
      const refill = ((nowMs - bucket.updatedAtMs) / 1000) * this.#ratePerSec;
      bucket.tokens = Math.min(this.#burst, bucket.tokens + refill);
      bucket.updatedAtMs = nowMs;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  delete(key: string): void {
    this.#buckets.delete(key);
  }

  clear(): void {
    this.#buckets.clear();
  }
}

export interface WriteAheadAuditGateOptions {
  readonly audit: BrokerAudit;
  readonly timeoutMs?: number;
  /** Group-commit batch window in ms for `term.in` bursts (default 5 ms per S5). */
  readonly termInBatchMs?: number;
  /** Called whenever a durable audit write fails or times out. */
  readonly onAuditUnavailable?: () => void;
  /**
   * BLOCKER-2 (M6, SAT-18): the claimed (generation, boot) identity stamped on
   * every intent and outcome at this single choke point, so crash
   * reconciliation can select intents by an earlier generation. Absent
   * identity stamps nothing — a row never carries a fabricated generation.
   */
  readonly brokerIdentity?: () => BrokerIdentity | undefined;
}

export interface BrokerIdentity {
  readonly brokerGeneration: number;
  readonly bootId: string;
}

interface PendingBatchItem {
  readonly event: BrokerEvent;
  readonly meta: BrokerReceiptMeta;
  readonly resolve: (ok: boolean) => void;
}

/** Bounded `term.in` group-commit batch: at most 64 intents between flushes. */
const maxBatchItems = 64;

/**
 * Write-ahead durable audit gate with correlated `opId`s and 5 ms `term.in`
 * group-commit batching (S5 / Review #4). The batch is bounded: reaching
 * `maxBatchItems` flushes immediately, and an already-full batch refuses the
 * new intent (`false`, the mutation fails closed) instead of growing
 * unbounded between flushes.
 */
export class WriteAheadAuditGate {
  readonly #audit: BrokerAudit;
  readonly #timeoutMs: number;
  readonly #termInBatchMs: number;
  readonly #onAuditUnavailable?: () => void;
  readonly #brokerIdentity?: () => BrokerIdentity | undefined;
  #batch: PendingBatchItem[] = [];
  #batchTimer: ReturnType<typeof setTimeout> | undefined;
  #batchFlushInFlight = false;
  #healthy = true;
  #probe?: Promise<boolean>;

  constructor(options: WriteAheadAuditGateOptions) {
    this.#audit = options.audit;
    this.#timeoutMs = options.timeoutMs ?? 500;
    this.#termInBatchMs = options.termInBatchMs ?? 5;
    this.#onAuditUnavailable = options.onAuditUnavailable;
    this.#brokerIdentity = options.brokerIdentity;
  }

  /** The claimed identity stamped on every intent and outcome (or nothing). */
  #stamp(): BrokerIdentity | Record<string, never> {
    return this.#brokerIdentity?.() ?? {};
  }

  isHealthy(): boolean {
    return this.#healthy && !this.#audit.isSaturated();
  }

  probe(): Promise<boolean> {
    if (this.isHealthy()) return Promise.resolve(true);
    this.#probe ??= this.#audit.recordDurable('audit-probe', this.#stamp(), { timeoutMs: this.#timeoutMs })
      .then(committed => {
        if (committed) this.#healthy = true;
        return committed && this.isHealthy();
      })
      .finally(() => { this.#probe = undefined; });
    return this.#probe;
  }

  newOpId(): string {
    return randomUUID();
  }

  async commitIntent(
    event: BrokerEvent,
    meta: BrokerReceiptMeta,
    options: { readonly batch?: boolean } = {},
  ): Promise<boolean> {
    // The choke point owns the identity fields: a caller-supplied generation
    // can never override the claimed one.
    const intentMeta: BrokerReceiptMeta = { ...meta, ...this.#stamp(), phase: 'intent' };
    if (options.batch && this.#termInBatchMs > 0) {
      // Bounded batch: at capacity, flush immediately so the array never
      // grows unbounded between flushes; if a flush is already in flight
      // and the batch is still full, refuse this intent (fail closed).
      if (this.#batch.length >= maxBatchItems) {
        if (this.#batchFlushInFlight) {
          this.#recordHealth(false);
          return false;
        }
        if (this.#batchTimer) {
          clearTimeout(this.#batchTimer);
          this.#batchTimer = undefined;
        }
        void this.#flushBatch();
      }
      return new Promise<boolean>((resolve) => {
        this.#batch.push({ event, meta: intentMeta, resolve });
        if (this.#batch.length >= maxBatchItems) {
          if (this.#batchTimer) {
            clearTimeout(this.#batchTimer);
            this.#batchTimer = undefined;
          }
          void this.#flushBatch();
          return;
        }
        if (!this.#batchTimer && !this.#batchFlushInFlight) {
          // The flush timer stays referenced: every queued `commitIntent`
          // promise settles only when it fires, so releasing it lets the
          // loop drain with callers still pending. `close()` clears it.
          this.#batchTimer = setTimeout(() => {
            this.#batchTimer = undefined;
            void this.#flushBatch();
          }, this.#termInBatchMs);
        }
      });
    }
    const ok = await this.#audit.recordDurable(event, intentMeta, { timeoutMs: this.#timeoutMs });
    this.#recordHealth(ok);
    return ok;
  }

  recordOutcome(
    event: BrokerEvent,
    meta: BrokerReceiptMeta & { readonly outcome: NonNullable<BrokerReceiptMeta['outcome']> },
  ): void {
    this.#audit.record(event, 1, { ...meta, ...this.#stamp(), phase: 'outcome' });
    // MAJOR-4: a saturated outcomes queue fences write control through the
    // same transition as a failed intent — mutations stop instead of running
    // without their outcomes. Outcomes are never shed; the fence at
    // capacity is what stops new mutations.
    if (this.#audit.isSaturated()) this.#recordHealth(false);
  }

  close(): void {
    if (this.#batchTimer) {
      clearTimeout(this.#batchTimer);
      this.#batchTimer = undefined;
    }
    const dropped = this.#batch.splice(0);
    for (const item of dropped) item.resolve(false);
  }

  async #flushBatch(): Promise<void> {
    const items = this.#batch.splice(0);
    if (items.length === 0) return;
    this.#batchFlushInFlight = true;
    try {
      await Promise.all(items.map(async (item) => {
        const ok = await this.#audit.recordDurable(item.event, item.meta, { timeoutMs: this.#timeoutMs });
        this.#recordHealth(ok);
        item.resolve(ok);
      }));
    } finally {
      this.#batchFlushInFlight = false;
      // A batch that filled while this flush ran starts its own timer.
      if (this.#batch.length > 0 && !this.#batchTimer) {
        this.#batchTimer = setTimeout(() => {
          this.#batchTimer = undefined;
          void this.#flushBatch();
        }, this.#termInBatchMs);
      }
    }
  }

  #recordHealth(ok: boolean): void {
    if (ok) return;
    // r4 §4.3.5: the hook fires on the TRANSITION into audit-unavailable, not
    // on every failed write while already unhealthy.
    const wasHealthy = this.#healthy;
    this.#healthy = false;
    if (wasHealthy) this.#onAuditUnavailable?.();
  }
}

export interface OperationValidationResult {
  readonly ok: true;
  readonly byteCount?: number;
}

export interface OperationValidationFailure {
  readonly ok: false;
  readonly reason: 'disallowed-terminal-reply' | 'rate-limited' | 'payload-too-large' | 'invalid-origin' | 'invalid-size';
}

export class BrokerOperationAuthorizer {
  readonly #replyLimiter = new TerminalReplyRateLimiter();
  readonly #clock: BrokerClock;
  readonly auditGate?: WriteAheadAuditGate;

  constructor(options: { readonly clock: BrokerClock; readonly auditGate?: WriteAheadAuditGate }) {
    this.#clock = options.clock;
    this.auditGate = options.auditGate;
  }

  validateTerminalInput(
    channelKey: string,
    origin: unknown,
    dataB64: string,
    maxBytes = 4096,
  ): OperationValidationResult | OperationValidationFailure {
    if (origin !== 'user' && origin !== 'terminal-reply') {
      return { ok: false, reason: 'invalid-origin' };
    }
    if (typeof dataB64 !== 'string' || dataB64.length === 0) {
      return { ok: false, reason: 'payload-too-large' };
    }
    const raw = Buffer.from(dataB64, 'base64');
    if (raw.byteLength === 0 || raw.byteLength > maxBytes) {
      return { ok: false, reason: 'payload-too-large' };
    }
    if (origin === 'terminal-reply') {
      if (!isAllowedTerminalReply(raw)) {
        return { ok: false, reason: 'disallowed-terminal-reply' };
      }
      if (!this.#replyLimiter.allow(channelKey, this.#clock.now())) {
        return { ok: false, reason: 'rate-limited' };
      }
    }
    return { ok: true, byteCount: raw.byteLength };
  }

  validateResize(cols: unknown, rows: unknown): OperationValidationResult | OperationValidationFailure {
    if (typeof cols !== 'number' || typeof rows !== 'number' ||
        !Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) ||
        cols < 1 || cols > 1000 || rows < 1 || rows > 500) {
      return { ok: false, reason: 'invalid-size' };
    }
    return { ok: true };
  }

  clearChannel(channelKey: string): void {
    this.#replyLimiter.delete(channelKey);
  }

  clear(): void {
    this.#replyLimiter.clear();
  }
}
