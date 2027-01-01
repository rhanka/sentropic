import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolveEnrolmentRecordPath } from "../../../../enrolment-client/enrolment-record.js";
import { callLocalSocket, LocalCallError } from "../../../client.js";
import { isLocalCode } from "../../../frame.js";
import { localServicePaths } from "../../../paths.js";
import { REMOTE_PAUSED, REMOTE_STANDBY } from "../../../remote-module.js";
import { armRemote, cancelAutomaticStart, disarmRemote, readRemoteSetting, userId, type RemoteEnvironment } from "../../../remote-setting.js";
import type { LocalServiceStatus } from "../../../service.js";
import { readActiveRemoteEnrolment } from "../../../remote-enrolment.js";
import { LocalRefusal } from "../../../server.js";
import { automaticPairing, stillSelected } from "./auto-pairing.js";
import { defaultListNativeInventoryForRemote } from "./catalogue-watch.js";
import { verifyAutomaticShares } from "./resume-shares.js";
import { readShareAllowlist, revokeAllShareOptIns } from "./share-allowlist.js";
import { createChronyClockSampler, type QualifiedClockSampler } from "./qualified-native-clock.js";
import { readManualAgent } from "./legacy-pairing.js";
import { recordRunningPairing } from "./pairing-record.js";
import { issuePhoneCode } from "./phone-code.js";
import { runnerMayBeRunning } from "./runner-control.js";
import { endManualAgent } from "./runner-detached.js";
import { outdatedAgent, outdatedAgentMessage } from "./runner-lock.js";
import { defaultIsInteractive } from "./service.js";
import { disableRemoteControlServing, enableRemoteControlServing, readRemoteControlServingState, stopStamp } from "./serving-state.js";
import { writeLinkStatusFile } from "./trunk-client.js";
import { pairingScope, type RemoteUpRunnerOptions } from "./up-runner.js";

interface EnableOptions {
  readonly root: string;
  readonly configDir: string;
  /** Absent when no pairing is saved here: the running agent then tells which one it uses. */
  readonly clusterId?: string;
  readonly confirm?: string;
  readonly env: RemoteEnvironment;
}

function resolvePairing(choice: Parameters<typeof automaticPairing>[0], env: RemoteEnvironment, afterDown = false) {
  try { return automaticPairing(choice, env, afterDown); }
  catch (error) { throw error instanceof LocalRefusal ? error : new LocalRefusal("remote-pairing-unavailable"); }
}

/**
 * `down` ends every share and keeps the pairing. The same command opens Remote again, with an empty list:
 * shares left by an interrupted `down` end here. Returns the stamp of that stop, the only one to lift.
 */
function finishDown({ root, configDir }: { root: string; configDir: string }, env: RemoteEnvironment): string | undefined {
  const stamp = stopStamp(root);
  if (readRemoteControlServingState(root).reason !== "down" || runnerMayBeRunning({ configDir, env })) return;
  const shares = readShareAllowlist({ configDir });
  if (shares.ok && shares.file.entries.length && !revokeAllShareOptIns({ configDir }).ok) {
    throw new LocalRefusal("remote-stop-unconfirmed");
  }
  return stamp;
}

function reopen(root: string, scope: string, stamp: string): void {
  try { if (enableRemoteControlServing(root, Date.now(), scope, () => stamp === stopStamp(root))) return; }
  catch (error) {
    // Written but not confirmed on the disk: close it again.
    if (readRemoteControlServingState(root).serving) disableRemoteControlServing(root, Date.now(), "down");
    throw error;
  }
  throw new LocalRefusal("remote-stopped");
}

function refusal(error: unknown): unknown {
  if (error instanceof LocalRefusal || (error instanceof Error && error.message.startsWith("h2a remote autostart: "))) return error;
  const code = (error as NodeJS.ErrnoException).code;
  return new LocalRefusal(code === "ENOSPC" || code === "EDQUOT" ? "remote-storage-full" : "remote-setting-write-failed");
}

/** Only reads the setting. An unknown answer counts as off. */
function startsAtBoot(env: RemoteEnvironment): boolean {
  const read = spawnSync("loginctl", ["show-user", String(userId()), "--property=Linger", "--value"],
    { env, encoding: "utf8", timeout: 3_000 });
  return read.status === 0 && read.stdout.trim() === "yes";
}

/** The host passes its explicit store addresses and chosen cluster, never a set of connection overrides. */
export async function enableRemoteAutoStart(options: EnableOptions): Promise<string> {
  const { message, phone } = await enable(options);
  const login = startsAtBoot(options.env) ? "" :
    "\nRemote returns at your login, not at boot: to change that, run loginctl enable-linger.";
  return `${message}${login}\nPhone permission code: ${phone.code}. One use, until ${phone.expiresAt}. ` +
    "It replaces any former code. Enter it on the Remote page to authorize one phone.";
}

async function enable({ root, configDir, clusterId: named, confirm, env }: EnableOptions) {
  if (!defaultIsInteractive() || confirm !== "autostart") throw new LocalRefusal("remote-terminal-required");
  const outdated = outdatedAgent({ configDir, env });
  if (outdated) throw new Error(outdatedAgentMessage("autostart", outdated));
  const uid = userId();
  const { controlSocket } = localServicePaths(env, uid, "remote");
  const agent = readManualAgent({ root, configDir, env });
  let clusterId: string;
  let migrated = false;
  try {
    const active = readActiveRemoteEnrolment(configDir);
    migrated = !named && !active;
    clusterId = named ?? active?.clusterId ?? recordRunningPairing(configDir, agent);
  } catch (error) { throw refusal(error); }
  const choice = { root, configDir, clusterId };
  const enabled = "Automatic start enabled." + (migrated ? ` The pairing is saved as ${clusterId}.` : "");
  let armed;
  let phone!: ReturnType<typeof issuePhoneCode>;
  try {
    const stamp = finishDown(choice, env);
    let scope: string;
    armed = armRemote(env, previous => {
      const selected = previous?.root === root && previous.configDir === configDir &&
        previous.clusterId === clusterId ? previous : choice;
      const { pairing, legacyServing, binding } = resolvePairing(selected, env, stamp !== undefined);
      scope = pairingScope(binding);
      // A reopened Remote names its pairing, so it has no former state to migrate.
      return { ...choice, pairing, legacyServing: stamp === undefined ? legacyServing : undefined };
    }, {
      prepare() { phone = issuePhoneCode(env); },
      open() { if (stamp !== undefined) reopen(root, scope, stamp); },
    });
  } catch (error) {
    if (migrated) rmSync(resolveEnrolmentRecordPath(configDir, clusterId), { force: true });
    throw refusal(error);
  }
  // Existing grants may predate the switch. Learn only from their exact current incarnation.
  const shares = readShareAllowlist(choice);
  if (shares.ok && shares.file.entries.some(grant => !grant.claudeProof)) {
    const read = defaultListNativeInventoryForRemote;
    try {
      await verifyAutomaticShares(await read({ env }), {
        configDir, env, read, current: () => stillSelected(armed, env),
        aliases: () => [], revoked: () => false, captureOnly: true
      });
    } catch { /* Existing grants remain limited to the original native incarnation. */ }
  }
  try {
    if (agent) {
      // Only a service that answers may replace the running agent.
      await callLocalSocket(controlSocket, uid, { operation: "status" }, { timeoutMs: 3_000 });
      await endManualAgent({ root, configDir, env }, agent);
    }
    const status = await callLocalSocket(controlSocket, uid, { operation: "enable", message: { module: "remote" } },
      { timeoutMs: 80_000 }) as LocalServiceStatus;
    const { state, reason } = status.modules.remote;
    if ((state === "restarting" || state === "paused") && isLocalCode(reason)) {
      const advice = reason === "remote-host-missing"
        ? "Check that h2a is executable on the user service's PATH."
        : "Check cluster-mesh status remote.";
      return { phone, message: `${enabled} Remote worker: ${state}, reason ${reason}. ${advice}` };
    }
    if (state === "standby") {
      return { phone, message: enabled + " Another Remote agent still runs, so the service waits. " +
        "End it with h2a remote down (this ends the current shares), then run this command again." };
    }
    return { phone, message: `${enabled} Remote worker: ${state}. Check the link with remote status.` };
  } catch (error) {
    if (error instanceof LocalCallError && !error.refused &&
        ["local-socket-missing", "local-socket-refused"].includes(error.code)) {
      return { phone, message: `${enabled} Waiting for the sentropic-remote user service.` };
    }
    return { phone, message: enabled + " Could not confirm service activation. Check cluster-mesh status remote." };
  }
}

type AutomaticStart = {
  root: string;
  configDir: string;
  env: RemoteEnvironment;
  automatic: NonNullable<RemoteUpRunnerOptions["automatic"]>;
} | { exit: number; reason: string };

/** No initial dial, signature or credential prompt until we know the pairing is still usable. */
export async function prepareAutomaticStart(env: RemoteEnvironment,
  clock: QualifiedClockSampler = createChronyClockSampler()): Promise<AutomaticStart> {
  try {
    const choice = readRemoteSetting(env);
    if (!choice || env.SENTROPIC_REMOTE_START !== choice.id || !stillSelected(choice, env)) {
      return { exit: REMOTE_PAUSED, reason: "remote-disabled" };
    }
    const { root, configDir } = choice;
    if (runnerMayBeRunning(choice)) return { exit: REMOTE_STANDBY, reason: "runner-lock-held" };
    const paired = automaticPairing(choice, env);
    const reading = await clock.sample({ fresh: true });
    const selected = () => stillSelected(choice, env);
    if (!selected()) return { exit: REMOTE_PAUSED, reason: "remote-disabled" };
    if (runnerMayBeRunning(choice)) return { exit: REMOTE_STANDBY, reason: "runner-lock-held" };
    if (!reading.ok || reading.sample.utcMs + reading.sample.utcErrorBoundMs >= paired.hardEnd) {
      if (reading.ok && reading.sample.utcMs - reading.sample.utcErrorBoundMs >= paired.hardEnd) {
        disarmRemote(env, root, choice.id);
        writeLinkStatusFile(root, { state: "stopped", reason: "enrolment-hard-expired" });
        return { exit: REMOTE_PAUSED, reason: "enrolment-hard-expired" };
      }
      const reason = reading.ok ? "clock-uncertain" : reading.reason;
      writeLinkStatusFile(root, { state: "disconnected", reason, clockQualified: false, clockRefusalReason: reason });
      return { exit: 1, reason };
    }
    const { bootTimeMs, utcMs, utcErrorBoundMs } = reading.sample;
    return {
      root, configDir, env: paired.env,
      automatic: {
        selected,
        onDefinitiveStop: () => { cancelAutomaticStart(root, env, choice.id); },
        bootDeadline: bootTimeMs + (paired.hardEnd - utcMs - utcErrorBoundMs),
        verify(binding) {
          try { return pairingScope(automaticPairing(choice, env).binding) === pairingScope(binding); }
          catch { return false; }
        },
      }
    };
  } catch (error) {
    return { exit: REMOTE_PAUSED, reason: error instanceof LocalRefusal ? error.code : "remote-pairing-unavailable" };
  }
}
