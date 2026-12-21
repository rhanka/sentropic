/** Decide whether new mail warrants a signed reminder in an idle host. */
import type { H2AEnvelope } from "./types.js";

export const H2A_WAKE_REASON_INBOX = "inbox" as const;

export interface InboxWakeInput {
  /** Envelope ids already woken on (persisted across ticks). */
  readonly seen: readonly string[];
  readonly inbox: readonly H2AEnvelope[];
  /** Accepted for compatibility. Only the signed drive header carries a timestamp. */
  readonly nowIso?: string;
}

export interface InboxWakeDecision {
  /** New (unseen) envelopes that triggered the wake. */
  readonly fresh: H2AEnvelope[];
  /** Fixed instruction for the receiver to sign. */
  readonly wake: string;
  /** Updated seen set (prior + fresh ids) for the next tick. */
  readonly seen: string[];
}

/** Keep the public formatter callable with its former arguments, but never interpolate mail. */
export function formatWakeLine(_fresh?: readonly H2AEnvelope[], _nowIso?: string): string {
  return "h2a inbox has pending mail.";
}

/** Decide a wake from new inbox envelopes; null when nothing is unseen. */
export function decideInboxWake(input: InboxWakeInput): InboxWakeDecision | null {
  const seenSet = new Set(input.seen);
  const fresh = input.inbox.filter((e) => !seenSet.has(e.id));
  if (fresh.length === 0) return null;
  return {
    fresh,
    wake: formatWakeLine(),
    seen: [...input.seen, ...fresh.map((e) => e.id)]
  };
}
