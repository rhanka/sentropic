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
  renew(signal: AbortSignal, force: boolean, checkStepUp: boolean): Promise<RenewalResult>;
  verification?(pending: boolean): void;
  renewed(waitingForDial: boolean): void;
  refused(reason: RenewalReason): void;
  /** The end of the site only pauses an automatic worker. */
  pausesAtSiteEnd?: boolean;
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
  #next = 0;
  #window = Infinity;
  #hard = Infinity;
  #link = 0;
  #linkEnd = 0;
  #leaseAtAuth = 0;
  #proofDuringAuth = false;
  #deployment = Infinity;
  #recovering = false;
  #pending = false;
  #notice = 0;

  constructor(opts: PairingOptions) { this.#opts = opts; }

  stop(): void {
    this.#controller.abort();
    this.#clear();
  }

  authenticating(): void {
    this.#leaseAtAuth = this.#linkEnd;
    this.#proofDuringAuth = false;
  }

  // The cutoff is the minimum of two deadlines. A handshake spanning a
  // refresh can name either lease, or a new one we have not yet received.
  // With no prior lease the cutoff binds the socket alone.
  admitted(readyEnd: number, bootDeadline: number): void {
    this.#recovering = false;
    this.#deployment = readyEnd < Math.min(this.#leaseAtAuth, this.#linkEnd) ? bootDeadline : Infinity;
  }

  get timeboxed(): boolean { return this.#deployment < this.#hard; }

  get #siteEnd(): number { return this.#opts.pausesAtSiteEnd ? Infinity : this.#deployment; }

  get workerDeadline(): number | null {
    const end = Math.min(this.#siteEnd, this.#linkEnd ? this.#hard : this.#window);
    return Number.isFinite(end) ? end : null;
  }

  outlives(cutoff: number): boolean { return this.#linkEnd > cutoff; }

  beforeDial(boot: number, pairedDeadline?: number): boolean {
    // The first proof runs asynchronously. Neither it nor an HTTPS outage
    // may hold up a dial unless a known lease has actually expired.
    // An automatic worker has a qualified, pinned ceiling even before its first site response.
    // Keep the existing, shorter initial offline window until a renewal supplies its own.
    if (pairedDeadline !== undefined) this.#hard = Math.min(this.#hard, pairedDeadline);
    if (!this.#linkEnd) this.#window = Math.min(this.#window, boot + DEFAULT_ENROLMENT_SECURITY_CONFIG.refreshWindowDays * 86_400_000);
    this.#proofDuringAuth = false;
    this.#waiting = this.#linkEnd !== 0 && boot >= this.#link;
    this.#poll();
    return !this.#waiting && !this.#controller.signal.aborted;
  }

  leaseRefused(): boolean {
    if (this.#recovering) return false;
    this.#recovering = true;
    if (this.#proofDuringAuth) {
      this.#opts.renewed(true);
      return true;
    }
    this.#waiting = true;
    if (!this.#retry) this.#next = 0;
    this.#poll();
    return true;
  }

  // Sleep can span the challenge even when there is no socket to fence.
  canProve(): boolean {
    const boot = this.#opts.boot();
    return boot !== null && boot < Math.min(this.#hard, this.#window, this.#siteEnd);
  }

  /** Positive evidence that the pairing's own hard or refresh deadline has passed. */
  get pairingEnded(): boolean {
    const boot = this.#opts.boot();
    return boot !== null && (boot >= this.#hard || (this.#linkEnd !== 0 && boot >= this.#window));
  }

  get stepUpRequired(): boolean { return this.#pending; }

  requireVerification(): void {
    this.#notice++;
    this.#setPending(true);
    if (!this.#busy) this.#poll();
  }

  #setPending(pending: boolean): void {
    if (pending) {
      const boot = this.#opts.boot();
      if (boot !== null) this.#next = Math.min(this.#next, boot + 60_000);
    }
    if (pending === this.#pending) return;
    this.#pending = pending;
    this.#opts.verification?.(pending);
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
    const notice = this.#notice;
    let result: RenewalResult;
    try {
      // Finish the synchronous start or timer batch before touching the key.
      await Promise.resolve();
      if (signal.aborted) return;
      result = await this.#opts.renew(signal, this.#recovering && this.#waiting, this.#pending);
    } catch {
      result = { kind: 'retry' };
    }
    this.#busy = false;
    if (signal.aborted) return;
    if (result.kind === 'cancelled') return this.#schedule(1000);
    if (result.kind === 'stop') return this.#refuse(result.reason);
    const boot = this.#opts.boot();
    if (boot === null || boot < started) return this.#schedule(1000);
    if (result.kind === 'retry') {
      if (result.stepUp) this.#setPending(true);
      const base = Math.min(300_000, 2_000 * 2 ** Math.min(8, this.#retry++));
      this.#next = boot + Math.max(result.afterMs ?? 0, base * (0.9 + 0.2 * this.#opts.random()));
      return this.#poll();
    }
    // If a refusal crossed a challenge, a cached receipt is insufficient.
    // Conversely a fresh proof that crossed auth counts as the one retry.
    if (this.#recovering && this.#waiting && result.cached) return this.#poll();
    this.#proofDuringAuth = !result.cached;
    this.#retry = 0;
    const { lease, due } = result;
    // Charge the full exchange to the lease. A late HTTP reply must never
    // buy extra time, even if the machine slept while it was in flight.
    const offset = started - Date.parse(lease.serverTime);
    this.#hard = Math.min(this.#hard, offset + Date.parse(lease.hardExpiresAt));
    this.#window = offset + Date.parse(lease.refreshExpiresAt);
    this.#linkEnd = Date.parse(lease.linkAuthExpiresAt);
    this.#link = offset + this.#linkEnd;
    this.#next = offset + due;
    // A proof started before a notice cannot lift its restriction.
    this.#setPending(lease.stepUpRequired || notice !== this.#notice);
    if (boot >= Math.min(this.#hard, this.#window, this.#next)) return this.#poll();
    const waiting = this.#waiting;
    this.#waiting = false;
    this.#schedule(this.#next - boot);
    this.#opts.renewed(waiting);
  }
}
