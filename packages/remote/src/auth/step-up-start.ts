import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { BrokerClock, Generation } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type { RecoveryOp, StepUpPurpose } from '../ports/remote.ts';
import { buildOperateAcquireTargetId, buildRecoveryTargetId } from '../ports/remote.ts';

/**
 * MONDAY.md r3 §2.4 — the single ceremony entry point.
 *
 * r2 let any `GET /auth/step-up/launch?targetId=…` start a ceremony, so a cookie
 * thief could make the owner complete a ceremony for the thief's connection
 * challenge. r3 deletes that launcher. A ceremony now starts only through a
 * `startTicket` the broker issued over the live socket of the connection that
 * will consume the proof, handed over opener → popup → form body, and redeemed
 * once by `POST /auth/step-up/start`.
 *
 * The ticket is 128 bits of CSPRNG entropy in 22 base64url characters, is
 * stored server-side as SHA-256 only, lives 60 s, and is bound to the
 * `BrowserConnection` that requested it.
 */

/** Start-ticket lifetime. `§2.4`: 60 s. */
export const startTicketTtlMs = 60_000;
/** Challenge lifetime. `§2.4`: 300 s. */
export const challengeTtlMs = 300_000;

/** 22 base64url characters, i.e. 128 bits. */
const ticketPattern = /^[A-Za-z0-9_-]{22}$/u;

export function mintTicket(): string {
  return randomBytes(16).toString('base64url');
}

/** Only the hash is stored, so a memory dump never yields a usable ticket. */
export function hashTicket(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex');
}

export function isWellFormedTicket(value: unknown): value is string {
  return typeof value === 'string' && ticketPattern.test(value);
}

function equalHash(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** What a pending ceremony authorizes; never accepted from a client. */
export type StepUpIntent =
  | {
      readonly kind: 'operate-acquire';
      readonly connectionId: string;
      readonly siteSessionId: string;
      readonly userId: string;
      readonly acquireChallengeId: string;
      readonly targetId: string;
      readonly sid: string;
      readonly generation: Generation;
      readonly incarnation: string;
    }
  | {
      readonly kind: 'recovery';
      readonly op: RecoveryOp;
      readonly connectionId: string;
      readonly siteSessionId: string;
      readonly userId: string;
      readonly recoveryChallengeId: string;
      readonly stateGeneration: number;
      readonly targetId: string;
    };

/** The challenge this intent will consume, whichever ceremony it belongs to. */
export function intentChallengeId(intent: StepUpIntent): string {
  return intent.kind === 'recovery' ? intent.recoveryChallengeId : intent.acquireChallengeId;
}

export interface IssuedTicket {
  /** Travelled to the browser once; replaced by its hash here. */
  readonly startTicket: string;
  readonly ticketExpiresAtMs: number;
}

export interface PendingTicket {
  readonly ticketHash: string;
  readonly intent: StepUpIntent;
  readonly ticketExpiresAtMs: number;
  readonly challengeExpiresAtMs: number;
  used: boolean;
}

export type RedeemResult =
  | { readonly ok: true; readonly purpose: StepUpPurpose; readonly targetId: string; readonly intent: StepUpIntent }
  | { readonly ok: false };

/**
 * Returning a fresh ticket for one connection invalidates the previous one: a
 * connection has **one** pending ceremony at a time, so a thief cannot leave a
 * second valid ticket behind.
 */
export interface StartTicketRegistry {
  /** Registers a new pending ceremony and returns the fresh ticket. */
  issue(intent: StepUpIntent, options?: { readonly nowMs?: number }): IssuedTicket;
  /**
   * Redeems a ticket exactly once. Every failure is indistinguishable to the
   * caller (the route answers one generic `400 step-up-start-refused`).
   */
  redeem(startTicket: unknown): RedeemResult;
  /** Drops any pending ceremony of that connection (socket closed, state moved). */
  revokeConnection(connectionId: string): void;
  /** Drops pending ceremonies whose challenge no longer holds its predicate. */
  sweep(predicate: (intent: StepUpIntent) => boolean): void;
  pendingCount(): number;
  /** For tests: the intent behind a redeemed-then-revoked connection, never exposed on the wire. */
  peekConnection(connectionId: string): StepUpIntent | undefined;
}

export function createStartTicketRegistry(options: { readonly clock?: BrokerClock } = {}): StartTicketRegistry {
  const clock = options.clock ?? systemClock;
  const byHash = new Map<string, PendingTicket>();
  const byConnection = new Map<string, string>();
  const challenges = new Map<string, string>();

  function forget(ticketHash: string): void {
    const pending = byHash.get(ticketHash);
    byHash.delete(ticketHash);
    if (!pending) return;
    challenges.delete(intentChallengeId(pending.intent));
    if (byConnection.get(pending.intent.connectionId) === ticketHash) {
      byConnection.delete(pending.intent.connectionId);
    }
  }

  function sweepExpired(nowMs: number): void {
    for (const [hash, pending] of byHash) {
      if (nowMs >= pending.ticketExpiresAtMs || nowMs >= pending.challengeExpiresAtMs) forget(hash);
    }
  }

  return {
    issue(intent, issueOptions = {}) {
      const nowMs = issueOptions.nowMs ?? clock.now();
      sweepExpired(nowMs);
      const previous = byConnection.get(intent.connectionId);
      if (previous) forget(previous);
      const startTicket = mintTicket();
      const ticketHash = hashTicket(startTicket);
      const pending: PendingTicket = {
        ticketHash,
        intent,
        ticketExpiresAtMs: nowMs + startTicketTtlMs,
        challengeExpiresAtMs: nowMs + challengeTtlMs,
        used: false,
      };
      byHash.set(ticketHash, pending);
      byConnection.set(intent.connectionId, ticketHash);
      challenges.set(intentChallengeId(intent), ticketHash);
      return { startTicket, ticketExpiresAtMs: pending.ticketExpiresAtMs };
    },

    redeem(startTicket) {
      if (!isWellFormedTicket(startTicket)) return { ok: false };
      const ticketHash = hashTicket(startTicket);
      const pending = byHash.get(ticketHash);
      // Look the hash up, then burn it whatever happens next: no oracle, and no
      // second attempt with the same ticket.
      if (!pending) return { ok: false };
      const nowMs = clock.now();
      const expired = nowMs >= pending.ticketExpiresAtMs || nowMs >= pending.challengeExpiresAtMs;
      const alreadyUsed = pending.used;
      pending.used = true;
      forget(ticketHash);
      if (expired || alreadyUsed) return { ok: false };
      // Defence in depth: the stored hash must match the presented ticket.
      if (!equalHash(pending.ticketHash, ticketHash)) return { ok: false };
      return {
        ok: true,
        purpose: pending.intent.kind === 'operate-acquire' ? 'operate-acquire' : 'anomaly-step-up',
        targetId: pending.intent.targetId,
        intent: pending.intent,
      };
    },

    revokeConnection(connectionId) {
      const hash = byConnection.get(connectionId);
      if (hash) forget(hash);
    },

    sweep(predicate) {
      const nowMs = clock.now();
      for (const [hash, pending] of byHash) {
        if (nowMs >= pending.ticketExpiresAtMs || nowMs >= pending.challengeExpiresAtMs || !predicate(pending.intent)) {
          forget(hash);
        }
      }
    },

    pendingCount() {
      return byHash.size;
    },

    peekConnection(connectionId) {
      const hash = byConnection.get(connectionId);
      return hash ? byHash.get(hash)?.intent : undefined;
    },
  };
}

/** Builds the acquire intent with **server-derived** `purpose` and `targetId`. */
export function acquireIntent(input: {
  readonly meshId: string;
  readonly connectionId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly acquireChallengeId: string;
  readonly sid: string;
  readonly generation: Generation;
  readonly incarnation: string;
}): StepUpIntent {
  return Object.freeze({
    kind: 'operate-acquire' as const,
    connectionId: input.connectionId,
    siteSessionId: input.siteSessionId,
    userId: input.userId,
    acquireChallengeId: input.acquireChallengeId,
    targetId: buildOperateAcquireTargetId(input.meshId, input.connectionId, input.acquireChallengeId),
    sid: input.sid,
    generation: input.generation,
    incarnation: input.incarnation,
  });
}

/**
 * Builds the recovery intent. `§2.4`:
 * `targetId = "${meshId}:${op}:${connectionId}:${recoveryChallengeId}:${stateGeneration}"`,
 * so a recovery whose generation moved is refused by construction.
 */
export function recoveryIntent(input: {
  readonly meshId: string;
  readonly op: RecoveryOp;
  readonly connectionId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly recoveryChallengeId: string;
  readonly stateGeneration: number;
}): StepUpIntent {
  return Object.freeze({
    kind: 'recovery' as const,
    op: input.op,
    connectionId: input.connectionId,
    siteSessionId: input.siteSessionId,
    userId: input.userId,
    recoveryChallengeId: input.recoveryChallengeId,
    stateGeneration: input.stateGeneration,
    targetId: buildRecoveryTargetId(
      input.meshId, input.op, input.connectionId, input.recoveryChallengeId, input.stateGeneration,
    ),
  });
}
