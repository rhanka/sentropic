// In-memory admission gate of an unmanaged (npm -g) quiesce-and-swap.
//
// The gate never writes the operator pause (operator-stop.json). While it is
// closed, new JSON-RPC work is HELD (not refused, not counted as an admitted
// call) so the drain can complete. A held request is released either
//   - 'reopened'  : the handover rolled back or deferred; it is admitted here, or
//   - 'committed' : this generation retired; it is refused with an
//                   authenticated not_started proof (retry-safe) carrying a
//                   `handover` hint so a shim can re-dispatch on the successor.
// A hold is bounded; on expiry the request observes the current gate state.
export const GATE_STATES = Object.freeze(['OPEN', 'QUIESCING', 'STANDBY', 'COMMITTED']);

export class HandoverGate {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.state = 'OPEN';
    this.handoverId = null;
    this.successorGeneration = null;
    this.waiters = new Set();
    this.heldTotal = 0;
    this.maxHoldMs = 20_000;
    this.since = now();
  }
  closed() { return this.state !== 'OPEN'; }
  held() { return this.waiters.size; }
  snapshot() {
    return { state: this.state, handoverId: this.handoverId, held: this.waiters.size, heldTotal: this.heldTotal,
      successorGeneration: this.successorGeneration, since: this.since };
  }
  close(handoverId) {
    if (this.state !== 'OPEN') throw new Error('handover_gate_busy');
    this.state = 'QUIESCING'; this.handoverId = handoverId; this.successorGeneration = null; this.since = this.now();
  }
  standby() {
    if (this.state !== 'QUIESCING') throw new Error('handover_gate_state_invalid');
    this.state = 'STANDBY'; this.since = this.now();
  }
  reopen() {
    if (this.state === 'COMMITTED') throw new Error('handover_gate_committed');
    this.state = 'OPEN'; this.handoverId = null; this.successorGeneration = null; this.since = this.now();
    this.release('reopened');
  }
  commit(successorGeneration) {
    this.state = 'COMMITTED'; this.successorGeneration = successorGeneration ?? null; this.since = this.now();
    this.release('committed');
  }
  release(outcome) {
    for (const waiter of [...this.waiters]) waiter(outcome);
  }
  /** Hold one request until the gate resolves, `maxMs` elapses or `signal` aborts. */
  wait(maxMs, signal) {
    if (this.state === 'OPEN') return Promise.resolve('reopened');
    if (this.state === 'COMMITTED') return Promise.resolve('committed');
    this.heldTotal++;
    return new Promise(resolve => {
      let timer;
      const finish = outcome => {
        if (!this.waiters.has(finish)) return;
        this.waiters.delete(finish); clearTimeout(timer);
        signal?.removeEventListener?.('abort', aborted);
        resolve(outcome);
      };
      const aborted = () => finish('aborted');
      this.waiters.add(finish);
      timer = setTimeout(() => finish(this.state === 'OPEN' ? 'reopened' : this.state === 'COMMITTED' ? 'committed' : 'timeout'),
        Math.max(1, maxMs));
      timer.unref?.();
      if (signal?.aborted) aborted(); else signal?.addEventListener?.('abort', aborted, { once: true });
    });
  }
}

/** A refusal body the authenticated layer completes into a non-admission proof. */
export function handoverRefusal(gate, reason = 'admission_closed') {
  return { error: reason, accepted: false, execution: 'not_started', retrySafe: true,
    handover: { handoverId: gate.handoverId, state: gate.state, successorGeneration: gate.successorGeneration } };
}
