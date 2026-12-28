import { callLocalSocket, LocalCallError } from "../../../client.js";
import { isLocalCode } from "../../../frame.js";
import { localServicePaths } from "../../../paths.js";
import { REMOTE_PAUSED, REMOTE_STANDBY } from "../../../remote-module.js";
import { armRemote, cancelAutomaticStart, disarmRemote, readRemoteSetting, userId, type RemoteEnvironment } from "../../../remote-setting.js";
import type { LocalServiceStatus } from "../../../service.js";
import { LocalRefusal } from "../../../server.js";
import { automaticPairing, stillSelected } from "./auto-pairing.js";
import { defaultListNativeInventoryForRemote } from "./catalogue-watch.js";
import { verifyAutomaticShares } from "./resume-shares.js";
import { readShareAllowlist } from "./share-allowlist.js";
import { createChronyClockSampler, type QualifiedClockSampler } from "./qualified-native-clock.js";
import { runnerMayBeRunning } from "./runner-control.js";
import { outdatedAgent, outdatedAgentMessage } from "./runner-lock.js";
import { defaultIsInteractive } from "./service.js";
import { writeLinkStatusFile } from "./trunk-client.js";
import { pairingScope, type RemoteUpRunnerOptions } from "./up-runner.js";

interface EnableOptions {
  readonly root: string;
  readonly configDir: string;
  readonly clusterId: string;
  readonly confirm?: string;
  readonly env: RemoteEnvironment;
}

/** The host passes its explicit store addresses and chosen cluster, never a set of connection overrides. */
export async function enableRemoteAutoStart({ root, configDir, clusterId, confirm, env }: EnableOptions): Promise<string> {
  if (!defaultIsInteractive() || confirm !== "autostart") throw new LocalRefusal("remote-terminal-required");
  // Before the switch is saved (SPEC §2.3): an older running agent cannot
  // read what an automatic resume may write, so nothing is armed.
  const outdated = outdatedAgent({ configDir, env });
  if (outdated) throw new LocalRefusal(outdatedAgentMessage("on", outdated));
  const uid = userId();
  const { controlSocket } = localServicePaths(env, uid);
  const choice = { root, configDir, clusterId };
  let armed;
  try {
    armed = armRemote(env, previous => {
      const selected = previous?.root === root && previous.configDir === configDir &&
        previous.clusterId === clusterId ? previous : choice;
      try {
        const { pairing, legacyServing } = automaticPairing(selected, env);
        return { ...choice, pairing, legacyServing };
      } catch (error) {
        throw error instanceof LocalRefusal ? error : new LocalRefusal("remote-pairing-unavailable");
      }
    });
  } catch (error) {
    if (error instanceof LocalRefusal) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new LocalRefusal(code === "ENOSPC" || code === "EDQUOT" ? "remote-storage-full" : "remote-setting-write-failed");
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
    const status = await callLocalSocket(controlSocket, uid, { operation: "enable", message: { module: "remote" } },
      { timeoutMs: 80_000 }) as LocalServiceStatus;
    const { state, reason } = status.modules.remote;
    if ((state === "restarting" || state === "paused") && isLocalCode(reason)) {
      const advice = reason === "remote-host-missing"
        ? "Check that h2a is executable on the user service's PATH."
        : "Check cluster-mesh status.";
      return `Automatic start enabled. Remote worker: ${state}, reason ${reason}. ${advice}`;
    }
    return `Automatic start enabled. Remote worker: ${state}. Check the link with remote status.`;
  } catch (error) {
    if (error instanceof LocalCallError && !error.refused &&
        ["local-socket-missing", "local-socket-refused"].includes(error.code)) {
      return "Automatic start enabled. Waiting for the sentropic-mesh user service.";
    }
    return "Automatic start saved. Could not confirm service activation. Check cluster-mesh status.";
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
