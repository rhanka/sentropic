import { scopedLaunchEnv } from "./scoped-temp.mjs";
import { centralHttpRequest } from "./mcp-central-http.js";
/** Lightweight auto-start. Spawn this installation with no conversation environment. */
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
// PORT-EDGE: inject (P8b)
import { getH2aEntrypointPath, tryGetH2aPackageRoot } from "../inject-ports.js";
import { centralMcpMarkerPath, readCentralClientMarker, readCentralMcpMarker, type CentralMcpMarker, type CentralMcpPathsOptions } from "./mcp-central-discovery.js";
import { centralPausePath } from "./mcp-central-operator.js";
import { canonicalCentralRoot, centralAttachOnly, centralRoutingEnabled, centralSettings, isMemoryConfigured } from "./mcp-central-policy.js";
import type { CentralEvictionOptions, CentralProbeOptions } from "./mcp-central.js";

export function centralDaemonEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH", "HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
    "XDG_STATE_HOME", "XDG_CACHE_HOME", "REMOTE_CLI_CONFIG_HOME", "TMPDIR",
    "LANG", "LC_ALL", "H2A_MCP_AUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "H2A_VIBE_ENV_FILE",
    "H2A_MCP_CENTRAL_SYSTEMD_SCOPE", "H2A_MCP_CENTRAL_SYSTEMD_UNIT",
    "H2A_MCP_CENTRAL_QUIET_SCOPE_FALLBACK", "H2A_CENTRAL_MAX_OLD_SPACE_MB"
  ]) if (env[key] !== undefined) filtered[key] = env[key];
  const uid = process.geteuid?.();
  if (uid === undefined) return filtered;
  let home = env.HOME;
  if (!home || !isAbsolute(home)) {
    try { home = userInfo().homedir; }
    catch { return filtered; }
  }
  if (!isAbsolute(home) || home.includes(delimiter)) return filtered;
  const entries = env.PATH?.split(delimiter) ?? [];
  for (const bin of [join(home, ".local", "bin"), join(home, ".npm-global", "bin")]) {
    if (entries.includes(bin)) continue;
    try {
      const info = statSync(bin);
      if (info.isDirectory() && (info.uid === uid || info.uid === 0) && (info.mode & 0o022) === 0) entries.push(bin);
    } catch { /* The optional bin directory is absent or inaccessible. */ }
  }
  if (entries.length) filtered.PATH = entries.join(delimiter);
  return filtered;
}
export async function ensureCentralForRoot(root: string, paths: CentralMcpPathsOptions & {
  onSpawn?: (child: ChildProcess) => void;
  logPath?: () => string;
  env?: NodeJS.ProcessEnv;
  probeOptions?: CentralProbeOptions;
  evictionOptions?: CentralEvictionOptions;
  scopeOptions?: { runBusctl: (args: string[], env: NodeJS.ProcessEnv) => Promise<unknown> };
} = {}): Promise<CentralMcpMarker> {
  const { launchCentral } = await import("./handover/launch.js");
  const { installationForEntry, physicalPrefixForEntry } = await import("./handover/selection.js");
  const { markerDirectory } = await import("./mcp-central-discovery.js");
  // PORT-EDGE: inject (P8b)
  const entry = getH2aEntrypointPath();
  const installation = installationForEntry(entry);
  const env = paths.env ?? process.env;
  const memoryConfigured = isMemoryConfigured(env);
  const endpoint = env.H2A_MCP_CENTRAL_ENDPOINT ?? centralSettings(env).endpoint;
  // The daemon belongs to the shared store. Its first attachment must not
  // create project files or make that workspace's scratchpad a daemon default.
  const temporary: NodeJS.ProcessEnv = scopedLaunchEnv(
    { ...env, H2A_SESSION_SCRATCHPAD: resolve(root) }, root, "mcp-central",
  );
  delete temporary.H2A_SESSION_SCRATCHPAD;
  const result = await launchCentral({ directory: markerDirectory(paths), root, installation,
    // T8f (P13): prefer the registered package root over a prefix
    // invented from the (possibly overridden) entrypoint's neighbourhood.
    physicalPrefix: physicalPrefixForEntry(entry) ?? tryGetH2aPackageRoot() ?? dirname(dirname(entry)), fallbackEntry: entry,
    environment: { ...centralDaemonEnvironment(env), ...temporary, H2A_MCP_CENTRAL: "1", ...(endpoint ? { H2A_MCP_CENTRAL_ENDPOINT: endpoint } : {}) },
    allowSpawn: !memoryConfigured,
    onSpawn: paths.onSpawn, logPath: paths.logPath, probeOptions: paths.probeOptions,
    evictionOptions: paths.evictionOptions, scopeOptions: paths.scopeOptions });
  return result.marker;
}
export async function ensureCentralForShim(defaultEnabled = false, paths: CentralMcpPathsOptions = {}): Promise<CentralMcpMarker> {
  const env = paths.env ?? process.env;
  if (!centralRoutingEnabled(env, defaultEnabled)) throw new Error("central MCP is disabled; the live shim remains open until its host disconnects");
  if (centralAttachOnly(env)) throw new Error("central_unavailable: attach-only, waiting for central");
  return ensureCentralForRoot(canonicalCentralRoot(env), paths);
}
