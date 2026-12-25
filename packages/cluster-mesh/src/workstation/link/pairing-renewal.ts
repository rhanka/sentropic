import { DEFAULT_ENROLMENT_SECURITY_CONFIG } from '../../node-enrolment/config.js';
import type { RenewalResult } from '../enrolment-client/renewal.js';
import type { RenewalReason } from '../enrolment-client/renewal-http.js';

interface PairingClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

interface PairingOptions {
  clock: PairingClock;
  boot(): number | null;
  random(): number;
  renew(signal: AbortSignal): Promise<RenewalResult>;
  renewed(waitingForDial: boolean): void;
  refused(reason: RenewalReason): void;
}

// A schedule survives loss of a particular socket, never the end of the
// running link. All intervals use suspend-aware boot time, never wall time.
export class PairingRenewal {
  readonly #opts: PairingOptions;
  readonly #controller = new AbortController();
  #timer: unknown;
  #busy = false;
  #waiting = false;
  #retry = 0;
  #badNonces = 0;
  #next = 0;
  #window = Infinity;
  #hard = Infinity;
  #link = 0;
  #linkEnd = 0;

  constructor(opts: PairingOptions) { this.#opts = opts; }

  stop(): void {
    this.#controller.abort();
    this.#clear();
  }

  // The v1 socket's immutable cutoff may be the short link lease. Only
  // separate it from the worker ceiling when the site confirms that exact end.
  workerDeadline(readyEnd: number, bootDeadline: number): number {
    return readyEnd === this.#linkEnd ? this.#hard : Math.min(bootDeadline, this.#hard);
  }

  outlives(cutoff: number): boolean { return this.#linkEnd > cutoff; }

  beforeDial(boot: number): boolean {
    if (!this.#busy && !this.#retry && boot < this.#link && boot < this.#next) return true;
    this.#waiting = true;
    this.#poll();
    return false;
  }

  #clear(): void {
    if (this.#timer !== undefined) this.#opts.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(delay: number): void {
    this.#clear();
    // A Node timer can pause during suspend. Recheck boot time within a
    // minute of waking even when the transport reports no loss.
    this.#timer = this.#opts.clock.setTimeout(() => this.#poll(), Math.min(60_000, Math.max(1, delay)));
  }

  #poll(): void {
    if (this.#busy || this.#controller.signal.aborted) return;
    this.#clear();
    const boot = this.#opts.boot();
    if (boot === null) return this.#schedule(1000);
    if (boot >= this.#hard) return this.#refuse('enrolment-hard-expired');
    if (boot >= this.#window) return this.#refuse(this.#linkEnd ? 'enrolment-refresh-expired' : 'refresh-unavailable');
    if (boot < this.#next) return this.#schedule(Math.min(this.#next, this.#window, this.#hard) - boot);
    this.#busy = true;
    void this.#run(boot);
  }

  #refuse(reason: RenewalReason): void {
    this.stop();
    this.#opts.refused(reason);
  }

  async #run(started: number): Promise<void> {
    const signal = this.#controller.signal;
    let result: RenewalResult;
    try {
      // Finish the synchronous start or timer batch before touching the key.
      await Promise.resolve();
      if (signal.aborted) return;
      result = await this.#opts.renew(signal);
    } catch {
      result = { kind: 'stop', reason: 'refresh-invalid' };
    }
    this.#busy = false;
    if (signal.aborted || result.kind === 'cancelled') return;
    if (result.kind === 'stop') return this.#refuse(result.reason);
    const boot = this.#opts.boot();
    if (boot === null || boot < started) return this.#schedule(1000);
    if (result.kind === 'retry') {
      // A cold start has no server deadline until the first successful exchange.
      if (!this.#linkEnd) this.#window = Math.min(this.#window,
        started + DEFAULT_ENROLMENT_SECURITY_CONFIG.refreshWindowDays * 86_400_000);
      if (result.nonce && ++this.#badNonces >= 3) return this.#refuse('refresh-nonce-invalid');
      const base = Math.min(300_000, 2_000 * 2 ** Math.min(8, this.#retry++));
      this.#next = boot + Math.max(result.afterMs ?? 0, base * (0.9 + 0.2 * this.#opts.random()));
      return this.#poll();
    }
    this.#retry = this.#badNonces = 0;
    const { lease, due } = result;
    // Charge the full exchange to the lease. A late HTTP reply must never
    // buy extra time, even if the machine slept while it was in flight.
    const offset = started - Date.parse(lease.serverTime);
    this.#hard = Math.min(this.#hard, offset + Date.parse(lease.hardExpiresAt));
    this.#window = offset + Date.parse(lease.refreshExpiresAt);
    this.#linkEnd = Date.parse(lease.linkAuthExpiresAt);
    this.#link = offset + this.#linkEnd;
    this.#next = offset + due;
    if (boot >= this.#next) return this.#poll();
    const waiting = this.#waiting;
    this.#waiting = false;
    this.#schedule(this.#next - boot);
    this.#opts.renewed(waiting);
  }
}
