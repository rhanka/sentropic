/**
 * H2A-RA r4 (BRIEF §3 `h2a remote status`): the one report the operator reads.
 *
 * `status` answers four questions and nothing else: does a runner own the slot,
 * what is the link doing, which sessions are shared, and is the workstation
 * killed / still enforcing what it committed. Every answer is derived from the
 * durable records the other modules write, never from a second in-process copy,
 * so a status line cannot disagree with the state the workstation acts on.
 *
 * It is also the surface where a leak would be worst: a status line lands in
 * terminals, issues and pasted logs. So the report carries identities and
 * states, never secrets — no private key, no share revision VALUE (only whether
 * one exists), and from the environment only the NAMES that look like
 * production, never a value.
 */

import { renewalAdvice, renewalReason } from "../../../../enrolment-client/renewal-http.js";
import { readRunnerLockOwner, type RunnerLockOwner } from "./runner-lock.js";
import { readRemoteRunnerRecord } from "./runner-control.js";
import { readRunnerAuthority } from "./runner-authority-store.js";
import { readRemoteControlServingState } from "./serving-state.js";
import { readShareAllowlist } from "./share-allowlist.js";
import { readLinkStatusFile, type TrunkLinkRefusal, type TrunkLinkStatus } from "./trunk-client.js";
import { readRemoteControlKillFlag, type RemoteShareEnforcement } from "./service.js";
import { isRemoteControlKilledByEnv } from "./flag.js";
import { automaticStartEnabled } from "../../../remote-setting.js";
import { savedPhoneFingerprint } from "./phone-code.js";
import { productionEnvironmentVariableNames } from "./up-runner.js";
import type { ExclusionsLocationOptions } from "./exclusions.js";

/**
 * REVUE PR #691 P2-1: the ONE command that clears `serving.json`. `up` is the
 * only returning path the latch allows, and only once its interactive gate has
 * passed -- `--confirm up` is part of the command because the verb refuses
 * without it. `status` prints this so a latched workstation is recoverable
 * without anyone deleting a file by hand.
 */
export const SERVING_LATCH_RETURN_PATH = "h2a remote up --confirm up" as const;

/**
 * What the owner must do for the link to open, when waiting is not enough.
 *
 * `recovery-required` is a latch on the broker: every retry of this workstation
 * is refused until the owner confirms the recovery on the site.
 */
export const RECOVERY_REQUIRED_ADVICE =
  "action required: the site refuses this workstation until its owner confirms. The owner must confirm the recovery " +
  "on the remote-control site page (button \"Reprendre après un arrêt brutal (2FA)\"). A running agent then " +
  "reconnects by itself, usually within 30 s";

function linkAdvice(link: TrunkLinkStatus | null): string | null {
  const reason = renewalReason(link?.reason);
  if (reason) return renewalAdvice[reason];
  if (link?.state === "hard-expired") return renewalAdvice["enrolment-hard-expired"];
  if (link?.state === "revoked") return renewalAdvice["enrolment-revoked"];
  return link?.state === "disconnected" && link.reason === "recovery-required" ? RECOVERY_REQUIRED_ADVICE : null;
}

/** A reason may come from the broker: only a plain code reaches the line. */
const LINK_REASON_CODE = /^[A-Za-z0-9_:-]{1,64}$/;

export interface RemoteStatusRunner {
  /** Is the exclusive runner lock held by anyone right now? */
  readonly owned: boolean;
  /** The holder, as the lock record names it. Never includes a secret. */
  readonly owner: RunnerLockOwner | null;
  /** The version and the site of the agent, when it published them. Its start time is in `owner`. */
  readonly clientVersion: string | null;
  readonly site: string | null;
  /** The runner incarnation of the live authority, when one is published. */
  readonly incarnation: string | null;
  /** Absolute authority deadline (epoch ms), when one is published. */
  readonly authorityExpiresAtMs: number | null;
}

export interface RemoteStatusShare {
  readonly sid: string;
  readonly hostGeneration: string;
  readonly incarnation: string;
  readonly optedInAt: string;
  /** Approved before the running agent started: this share came back by itself. */
  readonly returned: boolean;
  /**
   * Whether this entry carries a 128-bit revision (§5.3). The VALUE stays off
   * the report: it is the capability a channel presents, so printing it would
   * hand a reader the token rather than the identity.
   */
  readonly hasShareRevision: boolean;
}

export interface RemoteControlStatus {
  readonly automaticStart?: boolean;
  readonly allowlistUnavailable?: boolean;
  /** The public fingerprint of the phone key of this pairing. */
  readonly phone?: string;
  readonly runner: RemoteStatusRunner;
  readonly link: TrunkLinkStatus | null;
  /** What the owner must do for the link to open; `null` when nothing is asked. */
  readonly linkAdvice: string | null;
  readonly lastRefusal: TrunkLinkRefusal | null;
  readonly shares: readonly RemoteStatusShare[];
  readonly kill: { readonly killed: boolean; readonly byEnv: boolean; readonly byFile: boolean; readonly at?: string };
  /** Committed, or committed with a cleanup the workstation could not confirm. */
  readonly enforcement: RemoteShareEnforcement;
  /**
   * REVUE PR #691 P2-1: the runner-wide serving latch (§6.3) and, when it is
   * up, HOW to lift it. The latch is fail-closed and deliberately not cleared
   * by a reconnect or by `on`; a `status` that only says "latched" leaves the
   * operator deleting a file by hand. `returnPath` is the exact command the
   * reviewer asked for, and `null` when nothing needs lifting.
   */
  readonly serving: {
    readonly serving: boolean;
    readonly reason: string | null;
    readonly returnPath: string | null;
  };
  /** NAMES only, sorted: a value is never read out of the environment here. */
  readonly productionEnvironmentNames: readonly string[];
  /** Whether the informational owner-access warning applies to this state. */
  readonly ownerAccessWarning: string | null;
}

export interface RemoteControlStatusOptions extends ExclusionsLocationOptions {
  readonly root: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Read the four answers. A record that cannot be read is reported as absent
 * rather than as a guess: `status` never invents a runner, a share or a
 * positive enforcement.
 */
export function readRemoteControlStatus(options: RemoteControlStatusOptions): RemoteControlStatus {
  const env = options.env ?? process.env;
  const scope: ExclusionsLocationOptions = {
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {})
  };
  // The runner lock and the keyring share one directory (BRIEF §3), so the
  // lock is resolved from the keyring options, never from the runtime store.
  const lockOwner = readRunnerLockOwner({
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env
  });
  const record = readRemoteRunnerRecord({ ...scope, env });
  const agent = record?.pid === lockOwner?.pid ? record : null;
  const authority = readRunnerAuthority(scope);
  const link = readLinkStatusFile(options.root) ?? null;
  const flag = readRemoteControlKillFlag(options.root);
  const killByEnv = isRemoteControlKilledByEnv(env);
  const allowlist = readShareAllowlist(scope);
  const serving = readRemoteControlServingState(options.root);

  // The serving latch and the readability of the grant file are independent.
  const shares: RemoteStatusShare[] = allowlist.ok
    ? allowlist.file.entries.map((entry) => ({
        sid: entry.sid,
        hostGeneration: entry.hostGeneration,
        incarnation: entry.incarnation,
        optedInAt: entry.optedInAt,
        returned: lockOwner !== null && Date.parse(entry.optedInAt) < Date.parse(lockOwner.startedAt),
        hasShareRevision: entry.shareRevision.length > 0
      }))
    : [];

  const automaticStart = automaticStartEnabled(env, options.root);
  const phone = automaticStart ? savedPhoneFingerprint(env) : undefined;
  return {
    automaticStart,
    ...(phone && { phone }),
    ...(!allowlist.ok && { allowlistUnavailable: true }),
    runner: {
      owned: lockOwner !== null,
      owner: lockOwner,
      clientVersion: agent?.clientVersion ?? null,
      site: agent?.site ?? null,
      incarnation: authority.state === "valid" ? authority.record.runnerIncarnation : null,
      authorityExpiresAtMs: authority.state === "valid" ? authority.record.authorityExpiresAtMs : null
    },
    link,
    linkAdvice: linkAdvice(link),
    lastRefusal: link?.lastRefusal ?? null,
    shares,
    kill: {
      killed: killByEnv || flag.kill,
      byEnv: killByEnv,
      byFile: flag.kill,
      ...(flag.at !== undefined ? { at: flag.at } : {})
    },
    enforcement: serving.serving || serving.reason === "down" ? "committed" : "committed-cleanup-unconfirmed",
    serving: {
      serving: serving.serving,
      reason: serving.reason ?? null,
      returnPath: serving.serving ? null : SERVING_LATCH_RETURN_PATH
    },
    productionEnvironmentNames: productionEnvironmentVariableNames(env),
    // A share keeps the owner's access; say so whenever one is live.
    ownerAccessWarning: shares.length > 0 ? "a shared session keeps the owner's access" : null
  };
}

/**
 * One human line, safe to paste. It names counts and states, never an identity
 * value: the detail belongs to the structured report, and a pasted line must
 * not become a list of session ids.
 */
export function remoteControlStatusLine(status: RemoteControlStatus): string {
  const runner = status.runner.owned ? `runner=owned${status.runner.incarnation !== null ? "" : "-unpublished"}` : "runner=free";
  const { owner, clientVersion, site } = status.runner;
  const agent = owner === null ? "" : ` agent=${clientVersion ?? "unknown"} since=${owner.startedAt} site=${site ?? "unknown"}` +
    ` returned=${status.shares.filter((share) => share.returned).length}`;
  // The reason is what tells a refused handshake from a dead network.
  const reason = status.link?.state === "disconnected" ||
    (status.link?.state === "stopped" && status.link.reason !== "down") ? status.link.reason : undefined;
  const link =
    status.link === null
      ? "link=idle"
      : status.link.state === "ready" && status.link.reason === "refresh-refused"
        ? "link=refresh-refused"
        : `link=${status.link.state}${reason !== undefined && LINK_REASON_CODE.test(reason) ? `:${reason}` : ""}`;
  // Q3/G8: whether this host's UTC clock qualified for the link, and either the
  // bound it measured or the reason it refused. Without it the line says
  // "link=ready" about a workstation that is authorizing nothing.
  const clock =
    status.link === null || status.link.clockQualified === undefined
      ? "clock=unknown"
      : status.link.clockQualified
        ? `clock=qualified:${status.link.utcErrorBoundMs ?? 0}ms`
        : `clock=unqualified:${status.link.clockRefusalReason ?? "unknown"}`;
  const verified = status.link?.state === "ready" && status.link.clockQualified === true;
  const withheld = status.shares.length === 0 ? 0 : verified ? status.link?.withheldShares : undefined;
  const prefix = status.automaticStart ? "autostart=on " : "";
  const explanation = status.link?.noNative ? "No native terminal is running, so these sessions stay private." :
    "Sharing requires a verified native terminal and permission.";
  const shares = status.allowlistUnavailable
    ? prefix + "shares=unknown (Cannot read the share list. Sharing is blocked.)"
    : !status.automaticStart ? `shares=${status.shares.length}`
    : prefix + `grants=${status.shares.length}` + (withheld === undefined ? " (waiting for verification)" :
      withheld ? ` not-shared=${withheld} (${explanation})` : "");
  const kill = status.kill.killed ? "kill=set" : "kill=clear";
  const enforcement = status.allowlistUnavailable ? "enforcement=unknown" :
    status.enforcement === "committed" ? "enforcement=committed" : "enforcement=cleanup-unconfirmed";
  // P2-1: a latched runner is the one state where the line must carry the way
  // out, not just the state -- otherwise the operator is told "cleanup
  // unconfirmed" and left to guess what clears it.
  const serving = status.serving.serving
    ? "serving=serving"
    : `serving=latched:${SERVING_LATCH_RETURN_PATH}`;
  const advice = status.linkAdvice ? ` -- ${status.linkAdvice}` : "";
  return `${runner}${agent} ${link} ${clock} ${shares} ${kill} ${enforcement} ${serving}${status.phone ? ` phone=${status.phone}` : ""}${advice}`;
}
