/**
 * LH-02 / LH-06 shared remote-control service: the one code path the CLI,
 * the skill and the MCP tools all call.
 *
 * Control order for `off` / `on` (LH-06):
 * 1. Unknown subcommand
 * 2. Feature flag (`H2A_REMOTE_CONTROL`, enabled by default)
 * 3. Terminal gate + typed confirmation (`on`, `up`, `reactivate`, `revoke`)
 * 4. Target validation (`invalid-session`, zero disk access)
 * 5. Disk exclusion read/write (`exclusions.ts`)
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync
} from "node:fs";
import { join } from "node:path";

import { syncDirectory } from "../identity/durable.js";
import { readRemoteControlKillFlag, remoteControlKillFlagFile } from "../../../../consent/stop-state.js";
import { cancelAutomaticStart } from "../../../remote-setting.js";
import { cliHost } from "../../../../conversation/adapters/registry.js";
import type { Cli } from "../../../../conversation/adapters/contract.js";
import { CAPTURE_TOOLS, captureProof } from "./conversation-consent.js";
import { listPresenceWithDiagnostics } from "../local-files/presence.js";
import { claudeProof, sameOwner, type FindClaude } from "./resume-shares.js";
import { drainHandoffs, WITHDRAWAL_PENDING } from "../../../../conversation/handoff.js";
import { clearQualifiedClockAnchor } from "./qualified-clock-anchor.js";
import { invalidateRunnerAuthority, readBootMs } from "./runner-authority-store.js";
import { AttachmentDirectory } from "./file-directory.js";
import { attachmentShare } from "./file-store.js";

import {
  isRemoteControlEnabled,
  isRemoteControlKilledByEnv,
  REMOTE_CONTROL_DISABLED_MESSAGE,
  REMOTE_CONTROL_OFF_ENV,
  resolveRemoteControlEnabled
} from "./flag.js";
import { validateSessionTarget, type ExclusionsLocationOptions } from "./exclusions.js";
import { readLinkStatusFile, writeLinkStatusFile, RESUME_HOLD_OFF_MS, type TrunkLinkRefusal, type TrunkLinkStatus } from "./trunk-client.js";
import { readShareAllowlist, reserveShareRevision, revokeAllShareOptIns, setShareOptIn, shareStoreStamp } from "./share-allowlist.js";
import { ANSWER_NOTICE, askConversationConsent, HISTORY_CONSENT, MASKING_NOTICE, type ConversationAnswer } from "../../../../conversation/consent.js";
import { runnerMayBeRunning } from "./runner-control.js";
import { acquireRunnerLock, outdatedAgent, outdatedAgentMessage } from "./runner-lock.js";
import { clearTrunkPongAnchor, obsoletePongAnchor, readTrunkPongAnchorBootMs } from "./trunk-pong-anchor.js";
import { ownerAccessWarningLines } from "./up-runner.js";
import { previewEverySession, shareEverySession } from "./share-all.js";
import { revokeAllSessionShares, revokeSessionShare, stopAllShares, stopAllSharesForOlderAgent } from "./share-revocation.js";
import {
  disableRemoteControlServing,
  withServingLock,
  readRemoteControlServingState
} from "./serving-state.js";
import { readRemoteControlStatus, remoteControlStatusLine, type RemoteControlStatus } from "./status.js";
import {
  defaultListNativeInventoryForRemote,
  type RemoteNativeInventory,
  type RemoteNativeInventoryReader,
  type RemoteNativeSessionSnapshot
} from "./catalogue-watch.js";
import { isInternalCompanionNativeId } from "./catalogue.js";
import { isCanonicalCatalogueSid, nativeCatalogueSid } from "./wire-ids.js";

export { readRemoteControlKillFlag, remoteControlKillFlagFile };

export const REMOTE_CONTROL_VERBS = [
  "up",
  "down",
  "status",
  "off",
  "on",
  "kill",
  "reactivate",
  "revoke"
] as const;

export type RemoteControlVerb = (typeof REMOTE_CONTROL_VERBS)[number];

export const REMOTE_CONTROL_GATED_VERBS: readonly RemoteControlVerb[] = [
  "up",
  "on",
  "reactivate",
  "revoke"
] as const;

export const REMOTE_CONTROL_GROUP = [
  "serve",
  "send",
  "mirror-serve",
  "mirror",
  "identity",
  ...REMOTE_CONTROL_VERBS
] as const;

export function isRemoteControlVerb(value: string | undefined): value is RemoteControlVerb {
  return value !== undefined && (REMOTE_CONTROL_VERBS as readonly string[]).includes(value);
}

export function defaultIsInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

export function remoteControlUnknownMessage(sub: string): string {
  return `h2a remote: unknown subcommand "${sub}" (${REMOTE_CONTROL_GROUP.join(", ")})`;
}

/**
 * Durably write one private JSON document: a fresh `0600` temp file, `fsync` on
 * the file, an atomic `rename` over the target, then `fsync` on the directory
 * so the replacement itself survives a crash (BRIEF r4 §9.2). Any step that
 * fails throws; the caller decides whether that is fail-closed.
 */
function writeDurablePrivateJson(dir: string, file: string, payload: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}.json`);
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      let offset = 0;
      while (offset < body.length) {
        const n = writeSync(fd, body, offset, body.length - offset);
        if (n <= 0) throw Object.assign(new Error("short write on kill flag"), { code: "ENOSPC" });
        offset += n;
      }
      chmodSync(tmp, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    syncDirectory(dir);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function setRemoteControlKillFlag(root: string): string {
  const dir = join(root, "remote-control");
  const file = remoteControlKillFlagFile(root);
  drainHandoffs(root, "immediate");
  withServingLock(dir, () => writeDurablePrivateJson(dir, file, { at: new Date().toISOString() }));
  drainHandoffs(root, "immediate");
  return file;
}

/** A kill flag that could not be made durable: the caller must stay closed. */
export class RemoteControlKillNotDurable extends Error {
  readonly code = "durable-flag-unconfirmed" as const;
}

/** Retire both parts of the native effect gate before any confirmation wait.
 * A failed removal must not prevent the other removal or closing the link. */
export function retireRunnerAuthority(root: string, options: ExclusionsLocationOptions): boolean {
  const retired = invalidateRunnerAuthority(options);
  return clearQualifiedClockAnchor({ root }) && retired;
}

/** Explicit down with no worker to run TrunkClient.stop(). Claim the slot
 * so a concurrent up cannot lose its own crash guard. */
export function clearIdleTrunkPongAnchor(root: string, options: ExclusionsLocationOptions): void {
  if (readTrunkPongAnchorBootMs(root) === null || runnerMayBeRunning(options)) return;
  const slot = acquireRunnerLock({ ...options, waitMs: 0 });
  if (!slot.ok) return;
  try {
    if (obsoletePongAnchor(root, readBootMs(options), RESUME_HOLD_OFF_MS)) clearTrunkPongAnchor(root);
  } finally { slot.handle.release(); }
}

/**
 * Only interactive, confirmed `reactivate` and the worker launched by a
 * confirmed `up` clear this flag. Renewal and reconnect leave it in place.
 */
export function clearRemoteControlKillFlag(root: string): { readonly cleared: boolean } {
  const file = remoteControlKillFlagFile(root);
  if (!existsSync(file)) return { cleared: false };
  rmSync(file, { force: true });
  syncDirectory(join(root, "remote-control"));
  return { cleared: true };
}

/** The explicit wire answer a kill may send, and only on a confirmed commit. */
export interface RemoteControlKillBye {
  readonly t: "bye";
  readonly ch: 0;
  readonly reason: "killed";
  readonly killId?: string;
}

export type RemoteControlDurableKillResult =
  | {
      readonly ok: true;
      readonly flagWritten: true;
      readonly denyConfirmed: true;
      readonly revoked: number;
      readonly bye: RemoteControlKillBye;
      /**
       * Always `true` on this branch: the bye is built only after the durable
       * flag and the deny state were both read back. The field exists so a
       * caller cannot mistake the order for an assumption.
       */
      readonly byeAfterFlagAndDeny: true;
    }
  | {
      readonly ok: false;
      readonly flagWritten: false;
      readonly reason: "durable-flag-unconfirmed";
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly flagWritten: true;
      readonly denyConfirmed: false;
      readonly revoked: 0;
      readonly reason: "deny-unconfirmed";
      readonly message: string;
    };

/**
 * The kill sequence of BRIEF r4 §9: fence and commit the durable flag, revoke
 * every share, and answer the explicit `bye` only when both are confirmed.
 *
 * On this function's own authority the bye is a LOCAL decision -- the caller
 * (the trunk client) hands it to the live connection. A failure at either step
 * returns `ok: false` with no `bye`: the workstation stays fail-closed rather
 * than claiming a shutdown it could not persist or enforce.
 */
export function remoteControlDurableKill(
  root: string,
  options: ExclusionsLocationOptions,
  _wiring: { readonly namespace?: string; readonly killId?: string; readonly confirmation?: "wait" | "immediate" } = {}
): RemoteControlDurableKillResult {
  let flagWritten = false;
  try {
    setRemoteControlKillFlag(root);
    // Read back: a flag this process cannot observe is not a durable flag.
    flagWritten = readRemoteControlKillFlag(root).kill;
  } catch {
    // Still retire the current authority and shares if persistence failed.
  }

  const cancelled = cancelAutomaticStart(root, options.env ?? process.env);
  const fenced = retireRunnerAuthority(root, options);
  const revoked = revokeAllShareOptIns(options, _wiring.confirmation);
  const after = readShareAllowlist(options);
  if (!flagWritten) {
    return {
      ok: false,
      flagWritten: false,
      reason: "durable-flag-unconfirmed",
      message: "durable-flag-unconfirmed: the kill flag did not survive the read-back"
    };
  }

  if (!cancelled || !fenced || !after.ok || after.file.entries.length !== 0) {
    return {
      ok: false,
      flagWritten: true,
      denyConfirmed: false,
      revoked: 0,
      reason: "deny-unconfirmed",
      message: "deny-unconfirmed: cannot verify the withdrawal of authority and shares"
    };
  }
  // A registration can also name this root with another store. Never wait
  // twice, or acknowledge a kill while any matching send remains in flight.
  if (!revoked.ok || !drainHandoffs(root, "immediate")) {
    return {
      ok: false,
      flagWritten: true,
      denyConfirmed: false,
      revoked: 0,
      reason: "deny-unconfirmed",
      message: revoked.ok ? WITHDRAWAL_PENDING : revoked.message
    };
  }

  return {
    ok: true,
    flagWritten: true,
    denyConfirmed: true,
    revoked: revoked.revoked,
    bye: _wiring.killId === undefined ? { t: "bye", ch: 0, reason: "killed" } : { t: "bye", ch: 0, reason: "killed", killId: _wiring.killId },
    byeAfterFlagAndDeny: true
  };
}

/**
 * A started agent is not an open link: the worker reports before its first
 * handshake is answered. `up` says so in words, so its `ok` cannot be read as
 * "connected". The words are about the link only: the verb also answers before
 * a detached worker has confirmed its start.
 */
export const LINK_NOT_ESTABLISHED_NOTICE =
  "the link to the site is NOT established yet: check it with `h2a remote status`";

function upLinkReport(root: string): { readonly linkEstablished: boolean; readonly notice?: string } {
  return readLinkStatusFile(root)?.state === "ready"
    ? { linkEstablished: true }
    : { linkEstablished: false, notice: LINK_NOT_ESTABLISHED_NOTICE };
}

function upWaitNotice(options: RemoteControlRunOptions): string | undefined {
  const anchor = readTrunkPongAnchorBootMs(options.root);
  if (anchor === null) return;
  const now = readBootMs(options);
  const remaining = RESUME_HOLD_OFF_MS - (now === null ? 0 : Math.max(0, now - anchor));
  if (remaining <= 0) return;
  const seconds = Math.ceil(remaining / 1000);
  return `Remote will wait up to ${seconds} second${seconds === 1 ? "" : "s"} for the previous connection to close.`;
}

// The CLI calls this synchronous verb, awaits stopDetachedRunner, then
// serializes the result and reads ok for its exit code. Sample once at
// first use so both answers agree. An immediate reader gets a refusal
// while the worker still owns the slot.
function downReport(options: ExclusionsLocationOptions): RemoteControlResult {
  let stopped: boolean | undefined;
  const confirmed = () => {
    if (stopped !== undefined) return stopped;
    stopped = !runnerMayBeRunning(options);
    const runtime = (options.env ?? process.env).XDG_RUNTIME_DIR;
    if (stopped && runtime) {
      try {
        const directory = new AttachmentDirectory(runtime);
        if (existsSync(directory.root)) {
          const live = readShareAllowlist(options);
          if (live.ok) directory.retained(new Set(live.file.entries.map(entry => attachmentShare(entry.shareRevision))),
            Date.now(), new Set());
        }
      } catch { /* An unavailable private directory is rechecked by the next agent. */ }
    }
    return stopped;
  };
  return {
    verb: "down",
    get ok() { return confirmed(); },
    get state() { return confirmed() ? "ok" : undefined; },
    get reason() { return confirmed() ? undefined : "stop-unconfirmed"; },
    get message() { return confirmed() ? undefined : "Could not confirm that Remote stopped."; },
    get agentRunning() { return confirmed() ? false : undefined; }
  } as RemoteControlResult;
}

export type RemoteControlResult =
  | {
      readonly ok: true;
      readonly verb: RemoteControlVerb;
      readonly state: "stubbed" | "ok" | "deferred";
      readonly killFlagFile?: string;
      /** `reactivate`: was a kill flag actually lifted? */
      readonly killCleared?: boolean;
      readonly kill?: boolean;
      readonly killByEnv?: boolean;
      readonly killByFile?: boolean;
      readonly at?: string;
      readonly sessionId?: string;
      readonly excluded?: boolean;
      readonly link?: TrunkLinkStatus;
      readonly lastRefusal?: TrunkLinkRefusal;
      /** `up`: false while the detached start is only requested. */
      readonly agentRunning?: boolean;
      /** `up`: the owner-access warning lines to print, names only. */
      readonly warning?: readonly string[];
      readonly alreadyRunning?: boolean;
      /** `up`: had the link reached `ready` when the verb answered? */
      readonly linkEstablished?: boolean;
      /** `up`: what to tell the operator while the link is not established. */
      readonly notice?: string;
      readonly revokedOptIns?: number;
      readonly optedIn?: boolean;
      readonly entryRemoved?: boolean;
      readonly acked?: boolean;
      readonly ackWaitMs?: number;
      /** `off` with `all`, or under an older agent: every shared session was stopped. */
      readonly stoppedAll?: boolean;
      /** With `stoppedAll`: how many sessions were shared. */
      readonly stoppedCount?: number;
      readonly message?: string;
      /** `on` / `off` with `all`: `message` is the whole plain text to print. */
      readonly all?: true;
      readonly generation?: string;
      readonly incarnation?: string;
      readonly enforcement?: RemoteShareEnforcement;
      readonly status?: RemoteControlStatus;
      readonly line?: string;
    }
  | { readonly ok: false; readonly verb: string; readonly reason: string; readonly message: string; readonly all?: true };

/**
 * REVUE PR #691 P0-2: what the production `up` entry point must supply for the
 * verb to actually start a link. The runner is built by the caller -- the CLI
 * holds the transport -- but the verb owns the ORDER: a latched runner is
 * cleared only here, after the terminal gate, and the runner's own start result
 * is what the verb reports. A `startRunner` that returns `ok: false` is a
 * refusal, never a silent success.
 */
export interface RemoteControlRunnerStart {
  readonly ok: boolean;
  readonly reason?: string;
  readonly message?: string;
  readonly pid?: number;
  /**
   * `up` clears the `serving.json` latch (P2-1). It returns whether a latch was
   * actually lifted, so `status` can say the runner is serving again.
   */
  readonly servingRestored?: boolean;
}

export interface RemoteControlRunOptions {
  readonly findConversation?: FindClaude;
  readonly root: string;
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isInteractive?: boolean;
  readonly confirm?: string;
  readonly liveChat?: boolean;
  readonly session?: string;
  /** `on` / `off`: every running session of this workstation. Never with `session`. `on` without `confirm` only shows the list. */
  readonly all?: boolean;
  /** `on` with live chat: ask for the conversation agreement. Defaults to the local terminal. */
  readonly askConversation?: (session: string, tool: Cli) => Promise<ConversationAnswer>;
  /** `up`: is the per-account agent already running? */
  readonly isAgentRunning?: () => boolean;
  /** `up`: start the agent; the returned pid is reported by `h2a remote status`. */
  readonly startAgent?: () => {
    readonly ok: boolean;
    readonly pid?: number;
    readonly reason?: string;
    /** What the start actually needed, when it failed. Reported verbatim. */
    readonly message?: string;
  };
  /**
   * REVUE PR #691 P0-2: `up` builds the native effect boundary here, so the
   * runner, the effect gate and the terminal bridge are one wiring instead of
   * three pieces nobody connected. Absent means the verb starts no link, which
   * is what a caller that only wants the refusal surface relies on.
   */
  readonly startRunner?: () => RemoteControlRunnerStart;
  /** `down`: stop the agent (the runner also stops the link). */
  readonly stopAgent?: (reason: string) => boolean;
  /** `on`/`off`: the native inventory that names the exact current identity. */
  readonly readNativeInventory?: RemoteNativeInventoryReader;
  /** `off`: how long the verb waits for the local cleanup acknowledgement. */
  readonly ackTimeoutMs?: number;
}

/**
 * BRIEF r4 §6: the verb distinguishes a committed local revocation from a
 * cleanup the workstation could not confirm.
 */
export type RemoteShareEnforcement = "committed" | "committed-cleanup-unconfirmed";

/**
 * The exact current native identity of one `sid`, or the refusal of the
 * day. A restarted host, an exited PTY and an ambiguous owner all answer null.
 */
export async function resolveNativeShareIdentity(
  session: string | undefined,
  readNativeInventory: RemoteNativeInventoryReader,
  options: ExclusionsLocationOptions & { readonly findConversation?: FindClaude; readonly root?: string }
): Promise<
  | { readonly ok: true; readonly sid: string; readonly generation: string; readonly incarnation: string; readonly proof?: string;
      readonly owner: RemoteNativeSessionSnapshot; readonly tool: Cli | null }
  | { readonly ok: false; readonly reason: string; readonly message: string }
> {
  // Companions are internal: never admissible, never listed, never shared. A
  // raw `*.h2a` name and the canonical sid of its digest are the same refusal,
  // so the anonymous case below cannot answer for one of them.
  if (isInternalCompanionNativeId(session ?? "")) {
    return { ok: false, reason: "unknown-session", message: `unknown-session: "${session ?? ""}" is not an admissible session` };
  }
  const sid =
    session !== undefined && isCanonicalCatalogueSid(session) ? session : nativeCatalogueSid(session ?? "");
  let inventory: RemoteNativeInventory;
  try {
    inventory = await readNativeInventory({ ...(options.env !== undefined ? { env: options.env } : {}) });
  } catch {
    return { ok: false, reason: "native-inventory-unavailable", message: "native inventory is unavailable" };
  }
  if (!inventory.complete) {
    return { ok: false, reason: "native-inventory-unavailable", message: "native inventory is incomplete" };
  }
  // The catalogue sid is a digest of the native id, so the exact native
  // session is found by digesting each candidate, never by stripping the prefix.
  const matches = inventory.sessions.filter((s) => nativeCatalogueSid(s.id) === sid);
  if (matches.length !== 1) {
    return {
      ok: false,
      reason: "invalid-session",
      message: `invalid-session: no single current native session answers to "${session ?? ""}"`
    };
  }
  const owner = matches[0]!;
  if (owner.status !== "running") {
    return { ok: false, reason: "invalid-session", message: "invalid-session: the native session is not running" };
  }
  if (isInternalCompanionNativeId(owner.id)) {
    return { ok: false, reason: "invalid-session", message: "Internal terminal cannot be shared." };
  }
  const tool = nativeShareTool(owner, options.root);
  const proof = tool === null || tool === "claude"
    ? await claudeProof(owner, options.env ?? process.env, options.findConversation) : undefined;
  if (proof) {
    const latest = await readNativeInventory({ env: options.env }).catch(() => null);
    const owners = latest?.complete && latest.sessions.filter(row => nativeCatalogueSid(row.id) === sid);
    if (!owners || owners.length !== 1 || !sameOwner(owner, owners[0])) {
      return { ok: false, reason: "invalid-session", message: "The shared terminal changed during confirmation." };
    }
  }
  return { ok: true, sid, owner, tool: proof ? "claude" : tool,
    generation: owner.generation, incarnation: owner.incarnation, ...(proof && { proof }) };
}

function nativeShareTool(owner: RemoteNativeSessionSnapshot, root?: string): Cli | null {
  if (owner.cliHost !== undefined) return cliHost(owner.cliHost);
  if (!root) return null;
  try {
    const matches = listPresenceWithDiagnostics(root, { includeExpired: false, sweep: false }).sessions
      .filter(presence => presence.mirroredAt === undefined && presence.launchContext?.nativePty?.session === owner.id);
    return matches.length === 1 ? cliHost(matches[0]?.host) : null;
  } catch { return null; }
}

async function stopAllSharesBecauseOlderAgent(
  options: RemoteControlRunOptions,
  env: Readonly<Record<string, string | undefined>>
): Promise<RemoteControlResult> {
  const before = readShareAllowlist(options);
  const entryRemoved = before.ok && options.session !== undefined &&
    before.file.entries.some((entry) => entry.sid === options.session);
  const stopped = await stopAllSharesForOlderAgent({
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env,
    ...(options.ackTimeoutMs !== undefined ? { ackTimeoutMs: options.ackTimeoutMs } : {})
  });
  if (!stopped.ok) {
    let latch = "Remote serving is blocked until you run `h2a remote up --confirm up`.";
    try {
      disableRemoteControlServing(options.root);
    } catch {
      latch = "Remote serving could not be blocked either.";
    }
    return { ok: false, verb: "off", reason: stopped.reason, message: `h2a remote off: ${stopped.message}${/[.!?]$/.test(stopped.message) ? "" : "."} ${latch}` };
  }
  const confirmed = stopped.acked && !stopped.stepFailed;
  if (!confirmed) {
    try {
      disableRemoteControlServing(options.root);
    } catch (err) {
      return {
        ok: false,
        verb: "off",
        reason: "share-allowlist-unavailable",
        message: `h2a remote off: every shared session was stopped because the running Remote agent is an older version and cannot stop one alone, but the fail-closed marker could not be written (${
          err instanceof Error ? err.message : String(err)
        })`
      };
    }
  }
  const sessions = `${stopped.revoked} shared session${stopped.revoked === 1 ? "" : "s"}`;
  return {
    ok: true,
    verb: "off",
    state: "ok",
    sessionId: options.session,
    entryRemoved,
    acked: stopped.acked,
    ackWaitMs: stopped.ackWaitMs,
    enforcement: confirmed ? "committed" : "committed-cleanup-unconfirmed",
    stoppedAll: true,
    stoppedCount: stopped.revoked,
    message: `h2a remote off: every shared session was stopped (${sessions})${options.all ? ". The running Remote agent is an older version"
      : " because the running Remote agent is an older version and cannot stop one alone"}; sharing stays unavailable until Remote is restarted.${
      confirmed ? "" : " The stop is not fully confirmed (unconfirmed), so Remote serving is blocked until you run `h2a remote up --confirm up`."
    }`
  };
}

/** `off --all`: asks nothing. An older agent takes the path of `off <session>`. */
async function stopEverySession(
  options: RemoteControlRunOptions,
  env: Readonly<Record<string, string | undefined>>
): Promise<RemoteControlResult> {
  if (outdatedAgent(options)) return stopAllSharesBecauseOlderAgent(options, env);
  const running = () => runnerMayBeRunning({ ...options, env });
  // With no agent there is no answer to wait for: the empty list is the stop.
  const stopped = await stopAllShares({ ...options, env,
    ackTimeoutMs: running() ? options.ackTimeoutMs : 0 });
  const confirmed = stopped.ok && !stopped.stepFailed && (stopped.acked || !running());
  let blocked = "Remote is blocked until you run h2a remote down, then h2a remote up --confirm up.";
  let latched = true;
  if (!confirmed) {
    try {
      disableRemoteControlServing(options.root);
    } catch {
      latched = false;
      blocked = "Remote could not be blocked either. Run h2a remote down now.";
    }
  }
  if (!stopped.ok) {
    return { ok: false, verb: "off", reason: stopped.reason, message: `The share list could not be emptied (${stopped.message}). ${blocked}` };
  }
  const count = stopped.revoked === 0 ? "No session was shared." : `Stopped sharing ${stopped.revoked} session${stopped.revoked === 1 ? "" : "s"}.`;
  const message = confirmed ? count : `${count}\n${
    stopped.acked ? "The stop is not fully confirmed." : "The agent did not confirm."} ${blocked}`;
  if (!latched) return { ok: false, verb: "off", reason: "share-allowlist-unavailable", message };
  return {
    ok: true, verb: "off", state: "ok", entryRemoved: stopped.revoked > 0, acked: stopped.acked, ackWaitMs: stopped.ackWaitMs,
    enforcement: confirmed ? "committed" : "committed-cleanup-unconfirmed", stoppedAll: true, stoppedCount: stopped.revoked, message
  };
}

async function remoteOff(
  options: RemoteControlRunOptions,
  env: Readonly<Record<string, string | undefined>>
): Promise<RemoteControlResult> {
  const sid = options.session;
  if (sid === undefined) {
    return { ok: false, verb: "off", reason: "invalid-session", message: "h2a remote off: invalid-session" };
  }
  // `off` addresses an OPT-IN, and only a canonical catalogue sid names one.
  // A raw native name would be hashed into a different sid and revoke
  // something nobody shared, so it is refused here rather than resolved. A
  // companion name is refused for what it is, like everywhere else.
  if (isInternalCompanionNativeId(sid)) {
    return {
      ok: false,
      verb: "off",
      reason: "unknown-session",
      message: `h2a remote off: unknown-session: "${sid}" is not an admissible session`
    };
  }
  if (!isCanonicalCatalogueSid(sid)) {
    return {
      ok: false,
      verb: "off",
      reason: "invalid-session",
      message: "h2a remote off: invalid-session: the opt-in target must be a canonical catalogue sid"
    };
  }
  if (outdatedAgent(options)) {
    return stopAllSharesBecauseOlderAgent(options, env);
  }
  const result = await revokeSessionShare({
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env,
    sid,
    ...(options.ackTimeoutMs !== undefined ? { ackTimeoutMs: options.ackTimeoutMs } : {})
  });
  if (!result.ok && result.reason === "agent-outdated") {
    return stopAllSharesBecauseOlderAgent(options, env);
  }
  if (!result.ok) {
    // A failed commit or missing confirmation both require the serving latch.
    try {
      disableRemoteControlServing(options.root);
    } catch {
      // The latch itself failed; the caller still sees the failure below.
    }
    return { ok: false, verb: "off", reason: result.reason, message: `h2a remote off: ${result.message}` };
  }
  if (!result.acked) {
    // BRIEF r4 §6.3: the deny is committed, the cleanup is not confirmed. The
    // marker is the deny the NEXT operation meets, so a lost channel cannot
    // keep serving even if the agent never answers.
    try {
      disableRemoteControlServing(options.root);
    } catch (err) {
      return {
        ok: false,
        verb: "off",
        reason: "share-allowlist-unavailable",
        message: `h2a remote off: the revocation committed but the fail-closed marker could not be written (${
          err instanceof Error ? err.message : String(err)
        })`
      };
    }
  }
  return {
    ok: true,
    verb: "off",
    state: "ok",
    sessionId: result.sessionId ?? sid,
    entryRemoved: result.entryRemoved,
    acked: result.acked,
    ackWaitMs: result.ackWaitMs,
    enforcement: result.acked ? "committed" : "committed-cleanup-unconfirmed"
  };
}

async function remoteOn(
  options: RemoteControlRunOptions,
  env: Readonly<Record<string, string | undefined>>
): Promise<RemoteControlResult> {
  // First, before the latch, the inventory and any prompt (SPEC §2.3): an
  // older running agent cannot read what `on` may write, so nothing changes.
  const outdatedOn = outdatedAgent(options);
  if (outdatedOn) {
    return { ok: false, verb: "on", reason: "agent-outdated", message: outdatedAgentMessage("on", outdatedOn) };
  }
  // A latched runner serves nothing: `on` cannot re-enable it, only a fresh
  // interactive `up` after verified native denial can.
  const serving = readRemoteControlServingState(options.root);
  if (!serving.serving) {
    return {
      ok: false,
      verb: "on",
      reason: "serving-disabled",
      message:
        "h2a remote on: serving-disabled (a revocation left cleanup unconfirmed; run a fresh interactive `h2a remote up` after verified native denial)"
    };
  }
  // An off or another confirmation during inventory lookup supersedes this request.
  const liveChat = options.liveChat === true;
  let expectedStoreStamp: string;
  try {
    expectedStoreStamp = shareStoreStamp(options);
  } catch {
    return { ok: false, verb: "on", reason: "share-allowlist-unavailable", message: "Cannot verify the current share." };
  }
  const readNativeInventory = options.readNativeInventory ?? defaultListNativeInventoryForRemote;
  const identity = await resolveNativeShareIdentity(options.session, readNativeInventory, {
    root: options.root,
    findConversation: options.findConversation,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env
  });
  if (!identity.ok) {
    return { ok: false, verb: "on", reason: identity.reason, message: `h2a remote on: ${identity.message}` };
  }
  const { owner, sid } = identity;
  const reservation = reserveShareRevision();
  const shareRevision = reservation.revision;
  const candidates = liveChat && identity.tool !== "claude" ? await Promise.all(
    (identity.tool ? [identity.tool] : CAPTURE_TOOLS)
      .map(async tool => ({ tool, proof: await captureProof(tool, sid, owner, shareRevision) }))
  ) : [];
  const matches = candidates.filter(item => item.proof);
  const tool = identity.tool ?? (matches.length === 1 ? matches[0]!.tool : "claude");
  const capture = matches.length === 1 ? matches[0]?.proof : undefined;
  const answer = !liveChat || (tool !== "claude" && !capture) ||
    (tool === "claude" && !identity.proof && (owner.pid !== undefined || identity.tool !== "claude")) ? "no-terminal" :
    options.askConversation ? await options.askConversation(options.session!, tool) :
      await askConversationConsent(options.session!, undefined, tool);
  if (answer === "refused") {
    return { ok: false, verb: "on", reason: "terminal-gate", message: "h2a remote on: conversation not accepted, nothing changed" };
  }
  if (answer === "accepted") {
    const latest = await readNativeInventory({ env }).catch(() => null);
    const matches = latest?.complete && latest.sessions.filter(row => nativeCatalogueSid(row.id) === sid);
    const next = matches && matches.length === 1 ? matches[0] : undefined;
    if (!next || !sameOwner(owner, next) ||
        (nativeShareTool(next, options.root) ?? tool) !== tool ||
        (tool !== "claude" && await captureProof(tool, sid, next, shareRevision) !== capture) ||
        (identity.proof && await claudeProof(next, env, options.findConversation) !== identity.proof)) {
      return { ok: false, verb: "on", reason: "invalid-session", message: "The selected conversation changed during confirmation." };
    }
  }
  const opted = setShareOptIn({
    reservation,
    ...(answer === "accepted" && liveChat && tool !== "claude" && capture &&
      { captureConsent: { tool, proof: capture } }),
    claudeProof: identity.proof,
    liveChat,
    ...(answer === "accepted" ? { historyConsent: HISTORY_CONSENT } : {}),
    expectedStoreStamp,
    sid: identity.sid,
    hostGeneration: identity.generation,
    incarnation: identity.incarnation,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env
  });
  if (!opted.ok) {
    return { ok: false, verb: "on", reason: opted.reason, message: `h2a remote on: ${opted.message}` };
  }
  const conversation = opted.entry.historyRevision !== undefined;
  return {
    ok: true,
    verb: "on",
    state: "ok",
    sessionId: identity.sid,
    generation: identity.generation,
    incarnation: identity.incarnation,
    ...(liveChat ? { warning: [conversation
      ? "The site receives messages, replies, tool arguments and results already written and to come. " + (tool === "claude" ? ANSWER_NOTICE + " " : "") + MASKING_NOTICE
      : "Conversation sharing requires a verified selection and consent on a local terminal."] } : {}),
    optedIn: true
  };
}

function checkRemoteControlDispatchGate(
  verb: string,
  env: Readonly<Record<string, string | undefined>>
): RemoteControlResult | null {
  if (isRemoteControlEnabled(env)) return null;
  const killedByEnv = isRemoteControlKilledByEnv(env);
  if (verb === "status" && killedByEnv && resolveRemoteControlEnabled({ ...env, [REMOTE_CONTROL_OFF_ENV]: undefined })) {
    return null;
  }
  return {
    ok: false,
    verb,
    reason: killedByEnv ? "killed-by-env" : "remote-control-disabled",
    message: killedByEnv
      ? `h2a remote ${verb}: killed by ${REMOTE_CONTROL_OFF_ENV}`
      : `h2a remote ${verb}: ${REMOTE_CONTROL_DISABLED_MESSAGE}`
  };
}

function refuseAllWithSession(verb: string, options: RemoteControlRunOptions): Extract<RemoteControlResult, { ok: false }> | null {
  return options.session === undefined ? null : { ok: false, verb, reason: "invalid-session",
    message: `h2a remote ${verb}: invalid-session (--all and a session name cannot be used together)` };
}

/**
 * Run one remote-control verb against the shared service.
 */
export function runRemoteControlVerb(
  verb: string,
  options: RemoteControlRunOptions
): RemoteControlResult {
  if (!isRemoteControlVerb(verb)) {
    return {
      ok: false,
      verb,
      reason: "unknown-subcommand",
      message: remoteControlUnknownMessage(verb)
    };
  }
  // First, so that every answer to `all` says so.
  if (options.all === true && (verb === "off" || verb === "on")) return { ...(refuseAllWithSession(verb, options) ?? {
    ok: false, verb, reason: "async-required", message: `h2a remote ${verb}: runRemoteControlVerbAsync is required` }), all: true };
  const env = options.env ?? process.env;
  const gateRefusal = checkRemoteControlDispatchGate(verb, env);
  if (gateRefusal !== null) return gateRefusal;
  if ((REMOTE_CONTROL_GATED_VERBS as readonly string[]).includes(verb)) {
    const interactive = options.isInteractive ?? defaultIsInteractive();
    if (!interactive || options.confirm !== verb) {
      return {
        ok: false,
        verb,
        reason: "terminal-gate",
        message:
          `h2a remote ${verb}: requires an interactive terminal and typed ` +
          `confirmation (--confirm ${verb}); site-side approval is the human boundary`
      };
    }
  }
  if (verb === "off" || verb === "on") {
    if (!validateSessionTarget(options.session)) {
      return {
        ok: false,
        verb,
        reason: "invalid-session",
        message: `h2a remote ${verb}: invalid-session (exactly one non-empty session target is required)`
      };
    }
    // Both verbs need an await: `on` reads the native inventory, `off` waits
    // for the local cleanup acknowledgement. Answering `ok` here would report
    // a revocation that never happened.
    return {
      ok: false,
      verb,
      reason: "async-required",
      message: `h2a remote ${verb}: runRemoteControlVerbAsync is required`
    };
  }
  if (verb === "kill") {
    const kill = remoteControlDurableKill(options.root, options, { confirmation: "immediate" });
    if (!kill.ok) return { ok: false, verb, reason: kill.reason, message: kill.message };
    return { ok: true, verb, state: "ok", killFlagFile: remoteControlKillFlagFile(options.root) };
  }
  if (verb === "reactivate") {
    // The terminal gate above already required a TTY and `--confirm reactivate`.
    // Reading the flag before clearing it is what makes the verb honest: it
    // reports whether a kill was actually lifted, not that it ran.
    const cleared = clearRemoteControlKillFlag(options.root);
    return { ok: true, verb, state: "ok", killCleared: cleared.cleared };
  }
  if (verb === "up" || verb === "down") {
    const reason = verb === "down" ? "down" : "up";
    if (verb === "up" && (options.isAgentRunning?.() ?? false)) {
      return { ok: true, verb, state: "ok", agentRunning: true, alreadyRunning: true,
        notice: "Remote is already running.", ...upLinkReport(options.root) };
    }
    // Only the winner publishes link status. Read the old window before
    // the new worker arms its own pre-authentication guard.
    const notice = verb === "up" ? upWaitNotice(options) : undefined;
    // REVUE PR #691 P0-2: `up` runs the runner, and the runner is what builds
    // the effect gate and the terminal bridge. Reporting `ok` without calling
    // it is the state the review found: a verb that starts nothing while the
    // boundary denies everything.
    const started =
      verb === "up"
        ? (options.startRunner?.() ?? options.startAgent?.())
        : undefined;
    if (started !== undefined && !started.ok) {
      const failure = started.reason ?? "agent-start-failed";
      return {
        ok: false,
        verb,
        reason: failure,
        // The runner's own message says WHAT is missing; replacing it with the
        // reason code alone leaves the operator with `up-wiring-incomplete` and
        // no way to learn which part of the wiring is absent.
        message: started.message ?? `h2a remote up: agent start failed (${failure})`
      };
    }
    if (verb === "down") {
      // A service may already be starting under another XDG environment.
      // Pin the stop at the addressed root even if no worker has published a socket yet.
      let latched = false;
      try { disableRemoteControlServing(options.root, Date.now(), "down"); latched = true; } catch { /* still retire grants */ }
      const cancelled = cancelAutomaticStart(options.root, env);
      const stoppedAgent = options.stopAgent?.(reason);
      const fenced = retireRunnerAuthority(options.root, options);
      const stopped = revokeAllSessionShares(options);
      if (!runnerMayBeRunning(options, "down")) writeLinkStatusFile(options.root, { state: "stopped", reason, updatedAt: Date.now() });
      if (!latched) return { ok: false, verb, reason: "deny-unconfirmed", message: "Could not confirm that Remote stopped. A concurrent up may still open it. Retry remote down." };
      if (!cancelled || !fenced) return { ok: false, verb, reason: "deny-unconfirmed", message: "Cannot confirm removal of runner authority and automatic start." };
      if (!stopped.ok) return { ...stopped, verb };
      if (!stoppedAgent) clearIdleTrunkPongAnchor(options.root, options);
      return downReport(options);
    }
    // Only a start that names its process is a running agent. The detached start
    // has no pid yet: its caller adds the worker's verdict.
    return {
      ok: true,
      verb,
      state: "ok",
      agentRunning: started?.pid !== undefined,
      ...(started !== undefined ? upLinkReport(options.root) : {}),
      ...(notice && { linkEstablished: false, notice }),
      // BRIEF §3: a fresh `up` tells the operator that sharing hands over their
      // access, and which production-looking variables this environment holds.
      // Names only; the values never reach this line.
      ...(verb === "up" ? { warning: ownerAccessWarningLines(env) } : {})
    };
  }
  if (verb === "status") {
    const flag = readRemoteControlKillFlag(options.root);
    const killByEnv = isRemoteControlKilledByEnv(env);
    const killByFile = flag.kill;
    const link = readLinkStatusFile(options.root);
    // One report, read from the durable records, so `status` cannot disagree
    // with what the workstation acts on (BRIEF §3).
    const report = readRemoteControlStatus({
      root: options.root,
      ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
      env
    });
    return {
      ok: true,
      verb,
      state: "ok",
      kill: killByEnv || killByFile,
      killByEnv,
      killByFile,
      ...(flag.at !== undefined ? { at: flag.at } : {}),
      ...(link !== undefined ? { link } : {}),
      ...(link?.lastRefusal !== undefined ? { lastRefusal: link.lastRefusal } : {}),
      status: report,
      line: remoteControlStatusLine(report)
    };
  }
  if (verb === "revoke") {
    const revoked = revokeAllSessionShares(options);
    if (!revoked.ok) return { ...revoked, verb };
    return { ok: true, verb, state: "stubbed", revokedOptIns: revoked.revoked };
  }
  return { ok: true, verb, state: "stubbed" };
}

/**
 * Asynchronous variant for the central MCP event loop: acquires `.exclusions.lock`
 * with async `withLock` (`setTimeout`, zero `Atomics.wait`) for `off`/`on`.
 */
export async function runRemoteControlVerbAsync(
  verb: string,
  options: RemoteControlRunOptions
): Promise<RemoteControlResult> {
  if (verb !== "off" && verb !== "on") {
    return runRemoteControlVerb(verb, options);
  }
  const result = await runSharingVerb(verb, options);
  return options.all === true ? { ...result, all: true } : result;
}

async function runSharingVerb(verb: "on" | "off", options: RemoteControlRunOptions): Promise<RemoteControlResult> {
  const env = options.env ?? process.env;
  const gateRefusal = checkRemoteControlDispatchGate(verb, env);
  if (gateRefusal !== null) return gateRefusal;
  if (options.all === true) {
    const conflict = refuseAllWithSession(verb, options);
    if (conflict) return conflict;
    if (verb === "on" && options.confirm !== verb) {
      const preview = await previewEverySession({ ...options, env });
      return preview.ok ? { ...preview, verb, state: "ok" } : { ...preview, verb };
    }
  }
  if ((REMOTE_CONTROL_GATED_VERBS as readonly string[]).includes(verb)) {
    const interactive = options.isInteractive ?? defaultIsInteractive();
    if (!interactive || options.confirm !== verb) {
      return {
        ok: false,
        verb,
        reason: "terminal-gate",
        message:
          `h2a remote ${verb}: requires an interactive terminal and typed ` +
          `confirmation (--confirm ${verb}); site-side approval is the human boundary`
      };
    }
  }
  if (options.all === true) {
    if (verb === "off") return stopEverySession(options, env);
    const shared = await shareEverySession({ ...options, env });
    return shared.ok ? { ...shared, verb, state: "ok" } : { ...shared, verb };
  }
  if (!validateSessionTarget(options.session)) {
    return {
      ok: false,
      verb,
      reason: "invalid-session",
      message: `h2a remote ${verb}: invalid-session (exactly one non-empty session target is required)`
    };
  }
  return verb === "off" ? remoteOff(options, env) : remoteOn(options, env);
}
