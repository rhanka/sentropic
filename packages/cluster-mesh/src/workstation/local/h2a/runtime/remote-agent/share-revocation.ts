/**
 * Immediate revocation of a session opt-in (`h2a remote off <sid>`, BRIEF §6).
 *
 * Order, and nothing in it depends on the broker:
 * 1. under the SHARED remote-control lock, remove the allowlist entry;
 * 2. signal the running remote agent on a local control channel and wait at
 *    most `SHARE_REVOCATION_ACK_TIMEOUT_MS` for its acknowledgement;
 * 3. the agent releases the controller lease on the native host, closes every
 *    `term` channel of that `sid`, sends `cat.delta` (removed) and
 *    `term.closed { reason: 'opt-out' }`, and answers `excluded` to any
 *    `term.*` for it from that instant.
 *
 * The control channel is a small JSON file under the store root that the agent
 * polls. The allowlist entry is removed BEFORE the signal is written, so a
 * missed signal degrades to the existing file watch — a fallback, never a
 * dangling share. A lost or undeliverable signal never fails the revocation.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ensureDurableDirectory, replaceDurably } from "../identity/durable.js";
import {
  clearShareOptIn,
  emptyShareAllowlist,
  revokeAllShareOptIns,
  type ShareAllowlistOptions,
  type ShareRevokeAllResult
} from "./share-allowlist.js";

/**
 * The verb waits at most this long for the agent acknowledgement. The budget
 * must span several agent watch intervals (250 ms) plus cross-process
 * scheduling slack: at 500 ms a live, healthy agent on a loaded host missed
 * its own ack window and an `off` reported `committed-cleanup-unconfirmed`
 * for a cleanup that completed moments later (#958). The fail-closed latch
 * still applies when no ack arrives inside this budget (see serving-state).
 */
export const SHARE_REVOCATION_ACK_TIMEOUT_MS = 2_000 as const;
/** Stopping every session can close every terminal of a loaded workstation before the one answer, whatever the agent's age. */
export const SHARE_REVOCATION_ALL_ACK_TIMEOUT_MS = 10_000 as const;
/** How often the signal file is polled while waiting for the acknowledgement. */
export const SHARE_REVOCATION_POLL_INTERVAL_MS = 10 as const;
/** How often a running agent looks for a revocation signal. */
export const SHARE_REVOCATION_WATCH_INTERVAL_MS = 250 as const;

export interface ShareRevocationSignal {
  readonly t: "revoke";
  readonly sys: "sig";
  readonly seq: number;
  readonly at: number;
  readonly scope: string;
  readonly sid?: string;
  readonly all?: boolean;
}

export interface ShareRevocationAck {
  readonly t: "revoked";
  readonly sys: "ack";
  readonly seq: number;
  readonly at: number;
  readonly scope: string;
  readonly sid?: string;
  readonly all?: boolean;
  readonly channels: readonly number[];
  /** One entry per `sid` this agent closed (an `all` signal closes several). */
  readonly sids?: readonly { readonly sid: string; readonly channels: readonly number[] }[];
}

function revocationDir(root: string): string {
  return join(root, "remote-control");
}

/** `<root>/remote-control/revoke.json` — the signal the agent watches. */
export function resolveShareRevocationSignalPath(input: { readonly root: string }): string {
  return join(revocationDir(input.root), "revoke.json");
}

/** `<root>/remote-control/revoke-agents/` — one acknowledgement file per agent. */
function revocationAgentsDir(root: string): string {
  return join(revocationDir(root), "revoke-agents");
}

/** Default per-agent acknowledgement file, keyed by `scope`. */
export function resolveShareRevocationAckPath(input: {
  readonly root: string;
  readonly scope?: string;
}): string {
  return join(revocationAgentsDir(input.root), `${agentKey(input.scope)}.json`);
}

function agentKey(scope: string | undefined): string {
  const safe = (scope ?? "default").replace(/[^A-Za-z0-9._-]/g, "_");
  return safe.length > 0 ? safe : "default";
}

function writeRevocationRecord(targetPath: string, payload: unknown): boolean {
  const dir = dirname(targetPath);
  let published = false;
  try {
    ensureDurableDirectory(dir);
    replaceDurably(join(dir, `.tmp-${randomUUID()}`), targetPath, `${JSON.stringify(payload)}\n`, () => {
      published = true;
    });
  } catch {
    // The agent can already see a renamed signal even if the directory sync
    // failed. Only its matching acknowledgement can confirm closure.
  }
  return published;
}

function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Build the signal record; exported so tests can pin its shape. */
export function typeShareRevocationSignal(
  input: Omit<ShareRevocationSignal, "t" | "sys">
): ShareRevocationSignal {
  return {
    t: "revoke",
    sys: "sig",
    seq: input.seq,
    at: input.at,
    scope: input.scope,
    ...(input.sid !== undefined ? { sid: input.sid } : {}),
    ...(input.all !== undefined ? { all: input.all } : {})
  };
}

export interface ShareRevocationController {
  /** Start watching for revocation signals. */
  start(): void;
  stop(): void;
  /** Gate one `term.*` for `sid`: `excluded` once its opt-in was revoked. */
  gateTerm(
    sid: string,
    record: string
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: "excluded" };
  /** Apply the local closure now, without waiting for a signal. */
  revokeLocal(sid: string): { readonly channels: readonly number[] };
  isRevoked(sid: string): boolean;
}

export interface ShareRevocationControllerOptions {
  readonly root: string;
  readonly scope?: string;
  /** The agent's own clock, used for audit and announcement timestamps only. */
  readonly now?: () => number;
  /**
   * Every `sid` this agent currently serves. `h2a remote down` / `kill` revoke
   * every entry, so the agent closes all of them -- it owns that list.
   */
  readonly getServedSids?: () => readonly string[];
  /** Release the controller lease of `sid` on the native terminal host. */
  readonly onLeaseRelease: (sid: string) => void;
  /** Close one `term` channel of `sid`; output stops here. */
  readonly onTermChannelClose: (sid: string, ch: number) => void;
  /** Emit `cat.delta` with this `sid` in `removes`. */
  readonly onCatalogueRemove: (sid: string) => void;
  /** Emit `term.closed { reason }` for `sid`. */
  readonly onTermClosed: (sid: string, reason: string, channels: readonly number[]) => void;
  /** The `term` channels currently open for `sid`. */
  readonly getTermChannels: (sid: string) => readonly number[];
  readonly onAudit?: (event: {
    readonly kind: string;
    readonly sid?: string;
    readonly channels?: readonly number[];
    readonly at: number;
  }) => void;
}

/**
 * Apply the closure in the mandated order, then remember the `sid` as revoked
 * so every later `term.*` answers `excluded` without touching disk again.
 */
export function createShareRevocationController(
  options: ShareRevocationControllerOptions
): ShareRevocationController {
  const now = options.now ?? Date.now;
  const signalPath = resolveShareRevocationSignalPath({ root: options.root });
  const ackPath = resolveShareRevocationAckPath({ root: options.root, scope: options.scope });
  const revoked = new Set<string>();
  let lastSeq = 0;
  let timer: ReturnType<typeof setInterval> | null = null;

  function audit(sid: string, channels: readonly number[]): void {
    options.onAudit?.({ kind: "share.revoked", sid, channels, at: now() });
  }

  function revokeLocal(sid: string): { readonly channels: readonly number[] } {
    revoked.add(sid);
    announce("revoking", { sid });
    // 1. release the controller lease on the native host
    options.onLeaseRelease(sid);
    // 2. close every term channel of that sid -- output stops here
    const channels = [...options.getTermChannels(sid)];
    for (const ch of channels) {
      options.onTermChannelClose(sid, ch);
    }
    // 3. cat.delta (removed), then term.closed { reason: 'opt-out' }
    options.onCatalogueRemove(sid);
    options.onTermClosed(sid, "opt-out", channels);
    audit(sid, channels);
    return { channels };
  }

  function statePath(sid?: string): string | undefined {
    if (sid === undefined) return undefined;
    return join(revocationAgentsDir(options.root), `${agentKey(sid)}.json`);
  }

  /**
   * Per-`sid` closure record written for the verb: `revoking` lands BEFORE the
   * lease release, so an acknowledgement can never claim a closure that
   * has not started, and `revoked` carries the channels actually closed.
   */
  function announce(
    kind: "revoking" | "revoked",
    detail: { readonly sid: string; readonly channels?: readonly number[] }
  ): void {
    const stateFile = statePath(detail.sid);
    if (stateFile === undefined) return;
    writeRevocationRecord(stateFile, {
      t: kind,
      sys: "agent",
      scope: options.scope ?? "default",
      sid: detail.sid,
      ...(detail.channels !== undefined ? { channels: [...detail.channels] } : {}),
      at: now()
    });
  }

  function handleSignal(signal: ShareRevocationSignal): void {
    if (signal.t !== "revoke" || signal.sys !== "sig") return;
    if (signal.seq <= lastSeq) return;
    lastSeq = signal.seq;

    // `all` carries no sid list on the wire: the agent owns what it serves, and
    // the emptied allowlist refuses whatever it does not close here.
    const targets: string[] =
      signal.all === true
        ? [...new Set<string>(options.getServedSids?.() ?? [])]
        : signal.sid !== undefined
          ? [signal.sid]
          : [];
    const closed = new Map<string, readonly number[]>();
    for (const sid of targets) {
      closed.set(sid, revokeLocal(sid).channels);
    }

    writeRevocationRecord(ackPath, {
      t: "revoked",
      sys: "ack",
      // The agent's own clock is not the caller's: echo the signal `seq` back
      // (that is the correlation) and stamp the ack with the agent's time.
      seq: signal.seq,
      at: now(),
      scope: signal.scope,
      ...(signal.sid !== undefined ? { sid: signal.sid } : {}),
      ...(signal.all !== undefined ? { all: signal.all } : {}),
      channels: [...closed.get(signal.sid ?? "") ?? []],
      sids: [...closed.entries()].map(([sid, channels]) => ({ sid, channels: [...channels] }))
    } satisfies ShareRevocationAck);
    for (const [sid, channels] of closed) {
      announce("revoked", { sid, channels });
    }
  }

  function poll(): void {
    const signal = readJsonFile<ShareRevocationSignal>(signalPath);
    if (signal === null) return;
    handleSignal(signal);
  }

  return {
    start(): void {
      if (timer !== null) return;
      // Pick up a signal that arrived before the agent started watching.
      poll();
      timer = setInterval(poll, SHARE_REVOCATION_WATCH_INTERVAL_MS);
      timer.unref?.();
    },
    stop(): void {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
    gateTerm(
      sid: string,
      _record: string
    ): { readonly allowed: true } | { readonly allowed: false; readonly reason: "excluded" } {
      return revoked.has(sid) ? { allowed: false, reason: "excluded" } : { allowed: true };
    },
    revokeLocal,
    isRevoked(sid: string): boolean {
      return revoked.has(sid);
    }
  };
}

export type ShareRevocationResult =
  | {
      readonly ok: true;
      readonly sessionId?: string;
      readonly entryRemoved: boolean;
      readonly acked: boolean;
      readonly ackWaitMs: number;
      readonly signalPath: string;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid-session" | "share-allowlist-unavailable" | "deny-unconfirmed" | "agent-outdated";
      readonly message: string;
    };

export interface RevokeSessionShareOptions extends ShareAllowlistOptions {
  /** The store root holding `<root>/remote-control/`. */
  readonly root: string;
  readonly sid?: string;
  /** Revoke every entry (`h2a remote down` / `h2a remote kill`). */
  readonly all?: boolean;
  readonly scope?: string;
  readonly ackTimeoutMs?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** A published empty store needs the same closure signal even if a sender
 * has yet to confirm. A failed store write must not signal a committed deny. */
export function revokeAllSessionShares(options: RevokeSessionShareOptions): ShareRevokeAllResult {
  const result = revokeAllShareOptIns(options);
  if (!result.ok && result.reason !== "deny-unconfirmed") return result;
  const seq = Date.now();
  writeRevocationRecord(
    resolveShareRevocationSignalPath(options),
    typeShareRevocationSignal({ seq, at: seq, scope: options.scope ?? "default", all: true })
  );
  return result;
}

export type ShareStopAllResult =
  | {
      readonly ok: true;
      readonly revoked: number;
      readonly acked: boolean;
      readonly ackWaitMs: number;
      readonly signalPath: string;
      readonly stepFailed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "share-allowlist-unavailable" | "deny-unconfirmed";
      readonly message: string;
    };

export function stopAllSharesForOlderAgent(options: RevokeSessionShareOptions): Promise<ShareStopAllResult> {
  return stopAllShares(options, "older");
}

/** Empty the list, signal the agent, then wait for its answer to this signal. */
export async function stopAllShares(
  options: RevokeSessionShareOptions, reader: "current" | "older" = "current"
): Promise<ShareStopAllResult> {
  const sleep = options.sleep ?? defaultSleep;
  const scope = options.scope ?? "default";
  const signalPath = resolveShareRevocationSignalPath({ root: options.root });
  const emptied = emptyShareAllowlist(options, reader);
  if (!emptied.ok && emptied.reason !== "deny-unconfirmed") return emptied;
  const stepFailed = !emptied.ok;
  const seq = Date.now();
  const signalled = writeRevocationRecord(
    signalPath,
    typeShareRevocationSignal({ seq, at: seq, scope, all: true })
  );
  if (!signalled) {
    return { ok: true, revoked: emptied.revoked, acked: false, ackWaitMs: 0, signalPath, stepFailed: true };
  }
  const ackPath = resolveShareRevocationAckPath({ root: options.root, scope });
  const startedAt = Date.now();
  const deadline = startedAt + (options.ackTimeoutMs ?? SHARE_REVOCATION_ALL_ACK_TIMEOUT_MS);
  const pollMs = options.pollMs ?? SHARE_REVOCATION_POLL_INTERVAL_MS;
  for (;;) {
    const ack = readJsonFile<ShareRevocationAck>(ackPath);
    if (
      ack !== null &&
      ack.t === "revoked" &&
      ack.sys === "ack" &&
      ack.seq === seq &&
      ack.all === true &&
      ack.sid === undefined
    ) {
      return { ok: true, revoked: emptied.revoked, acked: true, ackWaitMs: Date.now() - startedAt, signalPath, stepFailed };
    }
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }
  return { ok: true, revoked: emptied.revoked, acked: false, ackWaitMs: Date.now() - startedAt, signalPath, stepFailed };
}

/**
 * Remove the opt-in(s) and ask the running agent to apply the closure. The
 * entry is removed FIRST so that a missed signal degrades to the file watch
 * rather than to a dangling share.
 *
 * `Date.now()` is used for the wait budget and the signal sequence rather than
 * an injected clock: the wait must advance in real time, and a frozen or
 * non-monotonic hook would either spin or never stop.
 */
export async function revokeSessionShare(
  options: RevokeSessionShareOptions
): Promise<ShareRevocationResult> {
  const sleep = options.sleep ?? defaultSleep;
  const scope = options.scope ?? "default";
  const signalPath = resolveShareRevocationSignalPath({ root: options.root });

  if (options.all === true) {
    const res = revokeAllSessionShares(options);
    if (!res.ok) return res;
    return { ok: true, entryRemoved: res.revoked > 0, acked: false, ackWaitMs: 0, signalPath };
  }

  if (options.sid === undefined) {
    return {
      ok: false,
      reason: "invalid-session",
      message: "invalid-session: a session target is required"
    };
  }
  const cleared = clearShareOptIn(options.sid, options);
  if (!cleared.ok && cleared.reason !== "deny-unconfirmed") return cleared;
  const sessionId = cleared.ok ? cleared.sessionId : options.sid;
  // The acknowledgement file is keyed by the CALLER's `scope`, not by the sid:
  // the per-sid records are the agent's own closure log.
  const ackPath = resolveShareRevocationAckPath({ root: options.root, scope });

  const seq = Date.now();
  const signalled = writeRevocationRecord(
    signalPath,
    typeShareRevocationSignal({ seq, at: seq, scope, sid: sessionId })
  );

  // The store already denies this session. Signal its closure even if a
  // conversation sender has yet to confirm, then preserve that result.
  if (!cleared.ok) return cleared;
  if (!signalled) {
    return {
      ok: true,
      sessionId,
      entryRemoved: cleared.removed,
      acked: false,
      ackWaitMs: 0,
      signalPath
    };
  }

  const startedAt = Date.now();
  const deadline = startedAt + (options.ackTimeoutMs ?? SHARE_REVOCATION_ACK_TIMEOUT_MS);
  const pollMs = options.pollMs ?? SHARE_REVOCATION_POLL_INTERVAL_MS;
  for (;;) {
    const ack = readJsonFile<ShareRevocationAck>(ackPath);
    if (
      ack !== null &&
      ack.t === "revoked" &&
      ack.sys === "ack" &&
      ack.seq === seq &&
      (ack.sid === undefined || ack.sid === sessionId)
    ) {
      return {
        ok: true,
        sessionId,
        entryRemoved: cleared.removed,
        acked: true,
        ackWaitMs: Date.now() - startedAt,
        signalPath
      };
    }
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }
  return {
    ok: true,
    sessionId,
    entryRemoved: cleared.removed,
    acked: false,
    ackWaitMs: Date.now() - startedAt,
    signalPath
  };
}

