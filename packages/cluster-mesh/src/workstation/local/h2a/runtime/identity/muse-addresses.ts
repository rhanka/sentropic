import { readFileSync } from "node:fs";
import { hasLivePresenceOwner, listPresenceWithDiagnostics, readKernelBootId, readProcFrame } from "../local-files/presence.js";
import { findBinding } from "./bindings.js";
import { readNativeLaunchPresence } from "./resolver.js";

// Both native wrappers take profile, name and binding as bash $1..$3.
// Compare with the original launch, independently of the provider's environment.
// No command line or binding is published. This grants no wake or session rights.
function providerLaunch(pid: number, cliPid: number) {
  const provider = readProcFrame(pid, true);
  const cli = readProcFrame(cliPid, true);
  if (!provider || !cli || pid === cliPid || cli.ppid <= 1) return;
  let ancestor = provider.ppid;
  for (let i = 1; ancestor > 1 && ancestor !== cliPid && i < 32; i++) {
    ancestor = readProcFrame(ancestor, true)?.ppid ?? 0;
  }
  if (ancestor !== cliPid || !readProcFrame(cli.ppid, true)) return;
  try {
    const [, option, script, , profile, name, binding] =
      readFileSync(`/proc/${cli.ppid}/cmdline`, "utf8").split("\0");
    if (option === "-lc" && script.includes("h2a_run_native_agent") && profile === "muse" && name && binding) {
      return { name, binding, start: provider.startTime };
    }
  } catch { /* Inaccessible procfs leaves the address unverified. */ }
}

export function museProviderStart(env: NodeJS.ProcessEnv, anchorPid: number = process.pid): number | undefined {
  const pid = Number(env.H2A_NATIVE_PRESENCE_PID);
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(anchorPid) || anchorPid <= 1) return;
  const launch = providerLaunch(anchorPid, pid);
  if (launch && launch.binding === env.H2A_NATIVE_PRESENCE_BINDING &&
      launch.name === env.H2A_NATIVE_PRESENCE_NAME) return launch.start;
}

export function museAddresses(root: string, terminal: string) {
  const { sessions, warnings } = listPresenceWithDiagnostics(root, { sweep: false });
  const rows = sessions.filter(row => row.mirroredAt === undefined &&
    row.launchContext?.nativePty?.session === terminal && hasLivePresenceOwner(row));
  const isCompanion = (row: typeof rows[number]) => row.host === "agent" &&
    row.instance.startsWith("agent:") && row.launchContext?.nativePty?.cliPid === undefined;
  const companions = rows.filter(isCompanion).map(row => row.instance);
  const candidates = rows.filter(row => !isCompanion(row));
  const instances = candidates.map(row => row.instance);
  const split = { status: "split/unbound", instances, companions };
  if (warnings.length || candidates.length !== 1) return split;
  const [row] = candidates;
  const cliPid = row.launchContext?.nativePty?.cliPid;
  if (!cliPid || !row.pid || !row.workspace?.id || row.host !== "muse" || !row.instance.startsWith("muse:") ||
      row.state !== "live" || !row.bootId || row.bootId !== readKernelBootId() ||
      Date.parse(row.heartbeatAt) > Date.now()) return split;
  const launch = providerLaunch(row.pid, cliPid);
  if (!launch || launch.start !== row.launchContext?.museProviderStart ||
      (row.startTime !== undefined && launch.start !== row.startTime)) return split;
  const presence = readNativeLaunchPresence("muse", key => ({
    H2A_NATIVE_PTY_SESSION: terminal, H2A_NATIVE_PRESENCE_NAME: launch.name,
    H2A_NATIVE_PRESENCE_BINDING: launch.binding,
  })[key]);
  const providerSessionId = presence?.bindingId ?? presence?.resumeId;
  if (!providerSessionId) return split;
  try {
    const binding = findBinding(root, { host: "muse", providerSessionId, workspaceId: row.workspace.id });
    if (binding?.instance === row.instance) return { status: "verified", instances, companions, sendTo: row.instance };
  } catch { /* A failed lookup must never suggest a recipient. */ }
  return split;
}
