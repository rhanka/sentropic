import { join } from 'node:path';
import { digest } from './wire.js';
import { readState, publishState, replaceState } from './state.js';

// #938: the ledger records a possible wake effect BEFORE the driver runs, so an
// inject that never settles is the one failure the drain cannot recover from:
// the operation stays pending under a live execution owner and pins every
// later handover drain (DEFERRED_BUSY). Every inject is therefore bounded.
// The bound is a safety valve, not a latency budget: a wake cut here is never
// reported delivered and is never replayed on this attachment (its intent stays
// UNKNOWN), so it must stay well above a slow host's real injection time.
// Versus #934: each subprocess in an `auto` wake chain is bounded at 5.5 s
// (5.0 s + 0.5 s grace), so healthy slow chains finish well under 30 s while a
// fully wedged sequential chain (33–49.5 s of timeouts) is cut at 30 s.
export const WAKE_INJECT_DEADLINE_MS = 30_000;

// #939: one wake reached revision 4400 (2 revisions/attempt, every tick). Attempts are bounded/spaced (index = attempts-1, last delay repeats); the last settles `undeliverable`.
export const WAKE_MAX_ATTEMPTS = 5;
export const WAKE_RETRY_DELAYS_MS = [0, 250, 1000, 4000];
export const WAKE_ATTEMPTS_EXHAUSTED = 'wake_attempts_exhausted';
export const WAKE_RECEIPT_UNKNOWN = 'native_wake_receipt_unknown';
export const WAKE_SELF_UNREACHABLE = 'self_addressed_unreachable';
// Legacy intents lack `attempts`: derive them from revision instead of resetting to 0.
export const priorAttempts = v => v ? (v.attempts ?? Math.floor(Math.max(0, (v.revision ?? 1) - 1) / 2)) : 0;
export const isWakeResidue = v => v.state === 'undeliverable' || (v.state === 'deferred' && priorAttempts(v) > 0);
export const wakeResidueItem = v => ({ attachmentId: v.attachmentId, key: v.key, envelopeIds: [...v.envelopeIds], attempts: priorAttempts(v), state: v.state, reason: v.reason ?? null });

/**
 * Runs `fn` and settles once it resolves, rejects, or `deadlineMs` elapses.
 * The losing side is observed and dropped, so a driver that answers after the
 * deadline can neither win the race nor raise an unhandled rejection.
 * @template T
 * @param {() => T | Promise<T>} fn
 * @param {number} deadlineMs
 * @returns {Promise<{state: 'settled', value: T} | {state: 'failed', error: unknown} | {state: 'expired'}>}
 */
export function settleWithinDeadline(fn, deadlineMs) {
  return new Promise(resolve => {
    let settled = false;
    const settle = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => settle({ state: 'expired' }), deadlineMs);
    timer.unref?.();
    new Promise(ready => ready(fn())).then(
      value => settle({ state: 'settled', value }),
      error => settle({ state: 'failed', error })
    );
  });
}

/** @typedef {boolean | 'controller-held' | 'unavailable' | 'refused' | 'deferred' | 'accepted' | 'unknown'} WakeDriveResult */

/**
 * Injects one signed wake line under a deadline.
 * `delivered` is true only when the driver confirmed acceptance in time; an expiry
 * and a failure both leave the effect unproven, and the outcome says which.
 * @param {(line: string) => WakeDriveResult | Promise<WakeDriveResult>} inject
 * @param {string} line
 * @param {number} deadlineMs
 */
export async function injectWithinDeadline(inject, line, deadlineMs) {
  const outcome = await settleWithinDeadline(() => inject(line), deadlineMs);
  return { delivered: outcome.state === 'settled' && (outcome.value === true || outcome.value === 'accepted'), outcome };
}

export class WakeJournal {
  constructor({ registry, token, ledger, injectDeadlineMs = WAKE_INJECT_DEADLINE_MS,
    maxAttempts = WAKE_MAX_ATTEMPTS, retryDelaysMs = WAKE_RETRY_DELAYS_MS, now = Date.now }) {
    this.registry = registry; this.token = token; this.ledger = ledger; this.pending = undefined;
    // A non-finite or non-positive bound would restore the unbounded await this
    // deadline exists to remove, so it falls back to the default instead.
    this.injectDeadlineMs = Number.isFinite(injectDeadlineMs) && injectDeadlineMs > 0 ? injectDeadlineMs : WAKE_INJECT_DEADLINE_MS;
    this.maxAttempts = Number.isSafeInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : WAKE_MAX_ATTEMPTS;
    this.retryDelaysMs = (Array.isArray(retryDelaysMs) && retryDelaysMs.length ? retryDelaysMs : WAKE_RETRY_DELAYS_MS)
      .map(delay => Number.isFinite(delay) && delay > 0 ? Math.ceil(delay) : 0);
    this.now = now;
  }
  intents() {
    this.registry.syncIfExternalChange();
    const map = this.registry.wakesByAttachment.get(this.token.attachmentId);
    return map ? [...map.values()] : [];
  }
  snapshot() { return { intents: this.intents() }; }
  // Status surface (#939): terminal or retrying wakes, with attempts. Residue, never a blocker.
  residue() {
    return this.intents().filter(isWakeResidue).map(wakeResidueItem);
  }
  retryDelayMs(attempts) {
    return this.retryDelaysMs[Math.min(attempts - 1, this.retryDelaysMs.length - 1)] ?? 0;
  }
  eligibleEnvelopeIds(ids) {
    const blocked = new Set(this.intents().filter(v => ['unknown', 'delivered'].includes(v.state) ||
      v.state === 'undeliverable').flatMap(v => v.envelopeIds));
    return ids.filter(id => !blocked.has(id));
  }
  // #939: refused with a code, never driven; no ledger op is opened.
  refuse(ids, instructionLine, reason) {
    return this.registry.withLockAsync(() => {
      this.registry.assertOwner(this.token);
      const eligible = this.eligibleEnvelopeIds([...new Set(ids)].sort());
      if (!eligible.length) return false;
      const key = digest({ attachmentId: this.token.attachmentId, envelopeIds: eligible });
      const path = join(this.registry.directory, `wake-${key.slice(7)}.json`);
      const old = readState(path, 'wakeIntent');
      const value = { schemaVersion: 1, revision: (old?.value.revision ?? 0) + 1, attachmentId: this.token.attachmentId,
        key, envelopeIds: eligible, instructionLine, state: 'undeliverable', result: null,
        attempts: priorAttempts(old?.value), nextAttemptAt: 0, reason };
      const written = old ? replaceState(path, value, 'wakeIntent', old) : publishState(path, value, 'wakeIntent');
      this.registry.recordWakeIntent(path, written.value);
      this.registry.bump();
      return true;
    });
  }
  perform(ids, instructionLine, inject) {
    if (this.pending) return this.pending;
    this.pending = this.execute(ids, instructionLine, inject).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  async execute(ids, instructionLine, inject) {
    const ticket = await this.registry.withLockAsync(() => {
      this.registry.assertOwner(this.token);
      const eligible = this.eligibleEnvelopeIds([...new Set(ids)].sort());
      if (!eligible.length) return null;
      const key = digest({ attachmentId: this.token.attachmentId, envelopeIds: eligible });
      const path = join(this.registry.directory, `wake-${key.slice(7)}.json`);
      let old = readState(path, 'wakeIntent');
      // #939: terminal/not-due intents return before any write, so a storm adds no revisions.
      const attempts = priorAttempts(old?.value);
      if (old && old.value.state === 'undeliverable') return null;
      if (old && old.value.state === 'deferred' && attempts >= this.maxAttempts) {
        const settled = replaceState(path, { ...old.value, revision: old.value.revision + 1, attempts, nextAttemptAt: 0, reason: WAKE_ATTEMPTS_EXHAUSTED, state: 'undeliverable', result: false }, 'wakeIntent', old);
        this.registry.recordWakeIntent(path, settled.value); this.registry.bump(); return null;
      }
      if (old && this.now() < (old.value.nextAttemptAt ?? 0)) return null;
      if (!old) {
        old = publishState(path, { schemaVersion: 1, revision: 1, attachmentId: this.token.attachmentId,
          key, envelopeIds: eligible, instructionLine, state: 'intent', result: null }, 'wakeIntent');
        this.registry.recordWakeIntent(path, old.value);
      }
      // Commit the possible effect before invoking the driver. A lost receipt
      // remains UNKNOWN even when a restart sees that no outcome was written.
      const operation = this.ledger.begin(this.token, `wake:${key}:${old.value.revision}`, 'wake');
      const started = replaceState(path, { ...old.value, instructionLine, revision: old.value.revision + 1,
        attempts: attempts + 1, nextAttemptAt: 0, reason: null, state: 'unknown', result: null }, 'wakeIntent', old);
      this.registry.recordWakeIntent(path, started.value);
      this.registry.bump();
      return { path, started, operation, instructionLine: started.value.instructionLine, attempts: attempts + 1 };
    });
    if (!ticket) return false;
    const { delivered, outcome } = await injectWithinDeadline(inject, ticket.instructionLine, this.injectDeadlineMs);
    if (outcome.state === 'expired') {
      // Expiry is not a delivery: the intent was committed UNKNOWN before the
      // driver ran and stays UNKNOWN, so the wake is never reported delivered
      // and never replayed on this attachment. Retiring the operation from the
      // active set is what lets a later drain complete instead of waiting
      // forever on a promise that can no longer be settled (#938).
      await this.ledger.abandonAsync(ticket.operation, { state: 'unknown', reason: 'inject_deadline_exceeded' });
      return false;
    }
    if (outcome.state === 'failed') {
      await this.ledger.finishAsync(ticket.operation, { state: 'unknown', error: String(outcome.error) }, true);
      return false;
    }
    const receipt = outcome.value;
    if (receipt === 'unknown') {
      // The helper is finished. Leave the intent unknown, with no live work to drain.
      await this.ledger.abandonAsync(ticket.operation, { state: 'unknown', reason: WAKE_RECEIPT_UNKNOWN });
      return false;
    }
    const refused = receipt === 'refused';
    const deferred = receipt === false || receipt === 'controller-held' || receipt === 'unavailable' || receipt === 'deferred';
    if (!delivered && !refused && !deferred) {
      await this.ledger.finishAsync(ticket.operation, { state: 'unknown' }, true); return false;
    }
    // #939: the last attempt settles undeliverable, never delivered; settle its operation first, outside any lock, so a crash leaves no blocker.
    const exhausted = deferred && ticket.attempts >= this.maxAttempts;
    if (exhausted) {
      await this.ledger.abandonAsync(ticket.operation, { state: 'unknown',
        reason: WAKE_ATTEMPTS_EXHAUSTED, attempts: ticket.attempts });
    }
    await this.registry.withLockAsync(() => {
      const updated = replaceState(ticket.path, { ...ticket.started.value, revision: ticket.started.value.revision + 1,
        state: delivered ? 'delivered' : refused || exhausted ? 'undeliverable' : 'deferred', result: delivered,
        nextAttemptAt: deferred && !exhausted ? this.now() + this.retryDelayMs(ticket.attempts) : 0,
        reason: exhausted ? WAKE_ATTEMPTS_EXHAUSTED : typeof receipt === 'string' && !delivered ? receipt : null }, 'wakeIntent', ticket.started);
      this.registry.recordWakeIntent(ticket.path, updated.value);
      this.registry.bump();
      if (!exhausted) this.ledger.finish(ticket.operation, { delivered });
    });
    return delivered;
  }
}
