import type { CatalogueClock, CatalogueTimerHandle } from '../link/catalogue-watch.js';
import type { CatalogueSessionRow } from '../link/catalogue-types.js';
import type { ShareAllowlistReadResult, ShareGateDecision } from '../link/share-allowlist.js';

const MAX_AGE_MS = 10_000;

// A missed poll can discard the private owner after withdrawal. This read
// only explains the denial. A new grant still needs a confirmed owner.
export function denyMissingOwner(sid: string, shares: ShareAllowlistReadResult) {
  if (!shares.ok) return { allowed: false, reason: shares.reason } as const;
  const listed = shares.file.entries.some(entry => entry.sid === sid);
  return { allowed: false, reason: listed ? 'not-operable' : 'excluded' } as const;
}

/** Only a complete native poll can add an operable identity or extend its lifetime. */
export class CatalogueContinuity {
  private confirmed = new Map<string, CatalogueSessionRow>();
  private confirmedAt = -Infinity;
  private waitingUntil = -Infinity;
  private timer: CatalogueTimerHandle | null = null;

  constructor(private readonly clock: CatalogueClock) {}

  // Stop invalidates every effect. Only a still-current watch can suspend
  // control, and a restarted watch has one poll budget to confirm its list.
  stop() {
    if (!this.stale() || this.awaitingList()) this.waitingUntil = Infinity;
    this.reset();
  }

  start() {
    if (this.waitingUntil === Infinity) this.waitingUntil = this.clock.now() + MAX_AGE_MS;
  }

  private awaitingList() {
    return this.clock.now() < this.waitingUntil;
  }

  // Keep the private identity for withdrawal checks across a silent first
  // poll. A responding owner that no longer lists it has already removed it.
  prepareIndex(index: Map<string, { nativeId: string }>, live: ReadonlyMap<string, unknown>, complete: boolean) {
    if (complete || !this.awaitingList()) return index.clear();
    for (const [sid, owner] of index) if (!live.has(owner.nativeId)) index.delete(sid);
  }

  decision(result: ShareGateDecision) {
    return !result.allowed && result.reason === 'catalogue-stale' && this.awaitingList()
      ? { ...result, awaitingList: true as const } : result;
  }

  reset() {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.confirmed.clear();
    this.confirmedAt = -Infinity;
  }

  update(rows: readonly CatalogueSessionRow[], complete: boolean, now: number, expire: () => void) {
    if (complete) {
      this.waitingUntil = -Infinity;
      this.reset();
      this.confirmedAt = now;
      // A blocked poll need not settle before the last confirmed list expires.
      const elapsed = this.clock.now() - now;
      this.timer = this.clock.setTimeout(() => {
        this.reset();
        expire();
      }, elapsed >= 0 ? Math.max(0, MAX_AGE_MS - elapsed) : 0);
    }
    const next = new Map<string, CatalogueSessionRow>();
    for (const row of rows) {
      if (!row.operable || !row.shareRevision || row.instanceStatus === 'revoked') continue;
      // A disappearing presence must not erase the instance subject to revocation.
      const original = complete ? row : this.confirmed.get(row.sessionId);
      if (original && (complete || this.keeps(row.sessionId, row, row.shareRevision))) next.set(row.sessionId, original);
    }
    this.confirmed = next;
  }

  instanceId(sid: string) {
    return this.confirmed.get(sid)?.instanceId;
  }

  /** A busy event loop can delay the expiry callback beyond the next effect. */
  stale(): boolean {
    const age = this.clock.now() - this.confirmedAt;
    return !(age >= 0 && age < MAX_AGE_MS);
  }

  /** A terminal without credit has no output poll to discover the expiry. */
  expiredSessions(previous: readonly CatalogueSessionRow[], current: readonly CatalogueSessionRow[]): string[] {
    if (!this.stale()) return [];
    const unknown = new Set(current.filter(row => row.state === 'unknown').map(row => row.sessionId));
    return previous.filter(row => row.operable && row.shareRevision && unknown.has(row.sessionId))
      .map(row => row.sessionId);
  }

  keeps(sid: string, target: { generation?: string; incarnation?: string }, revision?: string): boolean {
    const prior = this.confirmed.get(sid);
    return !this.stale() && !!prior && prior.generation === target.generation &&
      prior.incarnation === target.incarnation && prior.shareRevision === revision;
  }
}
