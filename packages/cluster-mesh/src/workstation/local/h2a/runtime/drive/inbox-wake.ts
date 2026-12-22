/**
 * EVO-1 inbox-wake handler (durable bug #3) — the glue between the pure
 * `decideInboxWake` (core) and a `H2ADriver`. On each call it reads the inbox,
 * decides whether anything is new, and if so injects a **signed** drive line
 * carrying only the fixed inbox hint via the injected driver.
 *
 * Driver-injected → unit-testable with `loggingDriver`/a fake; the real wake
 * (waking a live claude/codex) is the `nativeBackchannelDriver` + a live-host
 * smoke. Seeds `seen` from the inbox at construction so it does NOT wake on the
 * boot backlog — only on arrivals after the handler is wired.
 */
import { decideInboxWake } from "../../wake.js";
import type { H2AEnvelope } from "../../types.js";
import type { H2ALaunchContext } from "../../session.js";

import { formatSignedDriveInstruction, type DriveGuard, type H2ADriveRequest } from "./index.js";
import { injectWithinDeadline, WAKE_INJECT_DEADLINE_MS, WAKE_SELF_UNREACHABLE } from "../handover/wake.js";
import type { WakeJournal, WakeDriveResult } from "../handover/wake.js";

export interface InboxWakeDriver {
  drive(request: H2ADriveRequest): WakeDriveResult | Promise<WakeDriveResult>;
}

export interface InboxWakeHandlerDeps {
  readonly wakeTrace?: import("../mcp/wake-trace.js").WakeTrace;
  readonly journal?: WakeJournal;
  readonly restoredSeen?: readonly string[];
  /** This agent's instance id (signer + drive target — it wakes itself). */
  readonly instance: string;
  /** Read the current inbox for `instance` (e.g. `() => store.readInbox(instance)`). */
  readonly readInbox: () => H2AEnvelope[];
  /** Private key PEM for signing the drive line (from the local keyring). */
  readonly privateKeyPem: string;
  /** Injected driver (logging / native / command / …). */
  readonly driver: InboxWakeDriver;
  /** Optional host hint passed to the driver. */
  readonly host?: string;
  /**
   * Resolve the host's own launch context (its tmux pane) so the
   * local-tmux/native driver can target it.
   */
  readonly resolveLaunchContext?: () => H2ALaunchContext | undefined;
  /**
   * Resolve the native host's concrete PTY session. The signed line remains
   * addressed to `instance`; only the transport target uses this volatile id.
   */
  readonly resolveNativeSessionId?: () => string | undefined;
  /** Clock for the signed drive timestamp. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Hard bound on one injection (ms), applied only when no `journal` is
   * supplied. With a journal, the deadline is configured on `WakeJournal`
   * (`injectDeadlineMs` there) and this field is ignored. Defaults to
   * `WAKE_INJECT_DEADLINE_MS`: an inject with no deadline can hold the
   * handler's single in-flight slot for the life of the attachment and,
   * behind a journal, pin the handover drain.
   */
  readonly injectDeadlineMs?: number;
  /** #939: `false` = no local PTY/pane of our own, so a self-wake can only repeat `false`; refuse it. Undefined = unprobed. */
  readonly selfTargetReachable?: () => boolean;
  readonly log?: (line: string) => void;
}

/** Returns a handler; calling it injects a wake iff new inbox envelopes exist. */
export function createInboxWakeHandler(deps: InboxWakeHandlerDeps): (() => Promise<boolean>) & { checkpointState(): { seen: string[] } } {
  const now = deps.now ?? Date.now;
  const injectDeadlineMs = Number.isFinite(deps.injectDeadlineMs) && Number(deps.injectDeadlineMs) > 0
    ? Number(deps.injectDeadlineMs)
    : WAKE_INJECT_DEADLINE_MS;
  const read = () => {
    try { return deps.readInbox(); }
    catch (error) { deps.wakeTrace?.("read-failed"); throw error; }
  };
  // Seed from the current inbox: boot backlog must not trigger a wake.
  let seen: string[] = deps.restoredSeen ? [...deps.restoredSeen] : read().map((e) => e.id);
  const refused = new Set<string>();
  let pending: Promise<boolean> | undefined;
  const perform = async () => {
    const inbox = read().filter(e => !refused.has(e.id));
    const eligible = deps.journal ? new Set(deps.journal.eligibleEnvelopeIds(inbox.map(e => e.id))) : undefined;
    const decision = decideInboxWake({
      seen,
      inbox: eligible ? inbox.filter(e => eligible.has(e.id)) : inbox
    });
    if (!decision) { deps.wakeTrace?.("decision", "idle"); return false; }
    const ids = deps.wakeTrace && decision.fresh.map(e => e.id);
    const instructionLine = formatSignedDriveInstruction({
      from: deps.instance,
      to: deps.instance,
      instruction: decision.wake,
      privateKeyPem: deps.privateKeyPem,
      now
    });
    const launchContext = deps.resolveLaunchContext?.();
    const nativeSessionId = deps.resolveNativeSessionId?.();
    let guard: DriveGuard | undefined;
    const inject = (line: string) => Promise.resolve(deps.driver.drive({
      onGuard: reason => { guard = reason; },
      to: nativeSessionId && nativeSessionId.length > 0
        ? nativeSessionId
        : deps.instance,
      instructionLine: line,
      ...(deps.host ? { host: deps.host } : {}),
      ...(launchContext ? { launchContext } : {})
    })).then(ok => {
      if (guard === "helper-expired" || guard === "helper-unknown") return "unknown" as const;
      return guard === "draft" ? "deferred" as const : ok;
    });
    let ok: boolean;
    let failureDetail = "";
    let receipt: Exclude<WakeDriveResult, boolean> | undefined;
    if (deps.selfTargetReachable?.() === false) {
      deps.wakeTrace?.("decision", "refused", ids);
      // #939: no local target to prove a self-wake in, so refuse it with a code, never drive it. Without a journal, remember it in memory (kept out of `seen`).
      if (deps.journal) await deps.journal.refuse(decision.fresh.map(e => e.id), instructionLine, WAKE_SELF_UNREACHABLE);
      else decision.fresh.forEach(e => refused.add(e.id));
      deps.log?.(`inbox-wake: ${decision.fresh.length} new envelope(s) → refused (${WAKE_SELF_UNREACHABLE})`);
      return false;
    }
    deps.wakeTrace?.("decision", "drive", ids);
    if (deps.journal) {
      ok = await deps.journal.perform(decision.fresh.map(e => e.id), instructionLine, async (line: string) => {
        const result = await inject(line);
        if (typeof result === "string") receipt = result;
        return result;
      });
    } else {
      // No journal behind this handler, so there is nothing to settle in the
      // ledger — but the inject is still bounded: a driver that never answers
      // would otherwise hold the single in-flight slot for the life of the
      // attachment (#938).
      const outcome = await injectWithinDeadline(inject, instructionLine, injectDeadlineMs);
      ok = outcome.delivered;
      if (outcome.outcome.state === "settled" && typeof outcome.outcome.value === "string") {
        receipt = outcome.outcome.value;
        if (receipt === "refused" || receipt === "unknown") decision.fresh.forEach(e => refused.add(e.id));
      } else if (!ok) {
        failureDetail = outcome.outcome.state === "expired"
          ? ` (deadline ${injectDeadlineMs}ms exceeded)`
          : outcome.outcome.state === "failed" ? ` (${String(outcome.outcome.error)})` : "";
      }
    }
    if (receipt && receipt !== "accepted") failureDetail = ` (${receipt})`;
    // Advance `seen` ONLY on a successful drive: a transient failure (no pane,
    // tmux hiccup) must leave the envelope fresh so the next tick retries it,
    // instead of marking it seen and never waking on it again.
    if (ok) seen = decision.seen;
    deps.wakeTrace?.("receipt", ok ? "ok" : guard ?? "failed", ids);
    deps.log?.(`inbox-wake: ${decision.fresh.length} new envelope(s) → drive ${ok ? "ok" : `failed${failureDetail}`}`);
    return ok;
  };
  const handler = () => pending ??= perform().finally(() => { pending = undefined; });
  handler.checkpointState = () => ({ seen: [...seen] });
  return handler;
}
