/** Closed, immutable attachment context captured by the stdio shim. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readNativeLaunchPresence } from "./identity/resolver.js";
import { currentIdentity } from "./handover/admission.js";
import { validate } from "./handover/formats.js";
import { isSupportedCentralHost, type SupportedCentralHost } from "./mcp-central-qualification.js";

/**
 * Host-neutral central session identity check:
 * - claude: non-empty CLAUDE_CODE_SESSION_ID;
 * - any other supported host: valid h2a launch binding via readNativeLaunchPresence.
 */
export function hasNativeCentralIdentity(
  host: string | undefined,
  env: Readonly<Record<string, string | undefined>>
): boolean {
  if (!isSupportedCentralHost(host)) return false;
  if (host === "claude") return Boolean(env.CLAUDE_CODE_SESSION_ID?.trim());
  return Boolean(readNativeLaunchPresence(host, key => env[key]));
}

export const CENTRAL_ATTACHMENT_ENV = [
  "CLAUDE_CODE_SESSION_ID", "TMUX", "TMUX_PANE", "H2A_NATIVE_TARGET_SESSION",
  "H2A_NATIVE_PTY_SESSION", "H2A_NATIVE_SOCKET", "H2A_NATIVE_TERMINAL", "H2A_MCP_READY_FILE",
  "H2A_NATIVE_PRESENCE_NAME", "H2A_NATIVE_PRESENCE_BINDING", "H2A_NATIVE_PRESENCE_PID",
  "H2A_MCP_READY_NONCE", "H2A_IDENTITY_RETRY_MIN_MS", "H2A_HEARTBEAT_INTERVAL_MS",
  "H2A_NOTIFY_INTERVAL_MS", "H2A_SESSION_EXPIRY_MS", "REMOTE_DELEGATE_DEPTH",
  // The background/child gate (#957 B4) reads these: forward them, never launder a child.
  "H2A_SESSION_CLASS", "H2A_JOB_ID", "REMOTE_JOB_ID", "CLAUDE_CODE_CHILD_SESSION", "H2A_SUBAGENT"
] as const;
const FLAGS = new Set(["host", "auto-open", "wake", "name", "scope", "auto-upgrade", "upgrade-check", "registry-lock-digest"]);
export type CentralMcpAttachment = {
  version: 2;
  id: string;
  root: string;
  workspace: string;
  host: SupportedCentralHost;
  flags: Record<string, string>;
  env: Record<string, string>;
  /** Kept separate from the central session environment. */
  launchPath?: string;
  resume?: boolean;
  expectedInstance?: string;
  lazy?: boolean;
  shimProcessIdentity?: ReturnType<typeof currentIdentity>;
};

const PRINT_ARGV = new Set(["-p", "--print", "--prompt", "--input-format"]);
const BATCH_CGROUP_RE = /(?:^|\/)(?:h2a-session-[^/\n]+\.scope|h2a-lane-[^/\n]+\.scope|h2a-agents\.slice)(?:$|\/|\s)/;

function parentArgv(pid: number): readonly string[] | undefined {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    if (argv.at(-1) === "") argv.pop();
    return argv.length > 0 ? argv : undefined;
  } catch { return undefined; }
}
function ownCgroup(): string | undefined {
  try { return readFileSync("/proc/self/cgroup", "utf8"); } catch { return undefined; }
}

/** A1: ephemeral = agy `--auto-open`, no readiness/native/PTY invariant, print/headless parent or batch cgroup; `H2A_MCP_LAZY` overrides. */
export function isEphemeralAutoOpen(
  flags: Record<string, string>,
  env: NodeJS.ProcessEnv,
  argv: readonly string[] | undefined = parentArgv(process.ppid),
  options: { lazyAutoOpen?: string | undefined } = { lazyAutoOpen: env.H2A_MCP_LAZY }
): boolean {
  if (flags["auto-open"] === undefined) return false;
  if (options.lazyAutoOpen === "0") return false;
  if (options.lazyAutoOpen === "1") return true;
  if (flags.host !== "agy") return false;
  if (env.H2A_MCP_READY_FILE || env.H2A_MCP_READY_NONCE) return false;
  if (env.H2A_NATIVE_PRESENCE_NAME || env.H2A_NATIVE_PRESENCE_BINDING || env.H2A_NATIVE_PTY_SESSION) return false;
  if (argv?.some(arg => PRINT_ARGV.has(arg))) return true;
  return BATCH_CGROUP_RE.test(ownCgroup() ?? "");
}

export function captureCentralAttachment(root: string, workspace: string, flags: Record<string, string>, env: NodeJS.ProcessEnv): CentralMcpAttachment {
  if (!isSupportedCentralHost(flags.host)) throw new Error("unsupported central attachment host");
  return {
    version: 2, id: randomUUID(), root, workspace, host: flags.host, shimProcessIdentity: currentIdentity(),
    ...(env.PATH === undefined ? {} : { launchPath: env.PATH }),
    ...(isEphemeralAutoOpen(flags, env) ? { lazy: true } : {}),
    flags: Object.fromEntries(Object.entries(flags).filter(([key]) => FLAGS.has(key) && !(flags.host === "claude" && key === "wake"))),
    env: Object.fromEntries(CENTRAL_ATTACHMENT_ENV.flatMap(key => env[key] === undefined ? [] : [[key, env[key]!]]))
  };
}

export function parseCentralAttachment(encoded: string, root: string): CentralMcpAttachment {
  if (encoded.length > 12_000) throw new Error("central attachment context exceeds budget");
  const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as CentralMcpAttachment;
  if (value.version !== 2 || !isSupportedCentralHost(value.host) || !/^[0-9a-f-]{36}$/i.test(value.id) || value.root !== root ||
      !isAbsolute(value.workspace) || value.workspace.includes("\0") || !value.flags || typeof value.flags !== "object" || Array.isArray(value.flags) ||
      !value.env || typeof value.env !== "object" || Array.isArray(value.env)) throw new Error("invalid central attachment context or unsupported state root");
  for (const [key, v] of Object.entries(value.flags)) if (!FLAGS.has(key) || typeof v !== "string") throw new Error("unsupported central attachment flag");
  for (const [key, v] of Object.entries(value.env)) if (!(CENTRAL_ATTACHMENT_ENV as readonly string[]).includes(key) || typeof v !== "string" || v.includes("\0")) throw new Error("unsupported central attachment environment");
  if (value.launchPath !== undefined && (typeof value.launchPath !== "string" || value.launchPath.includes("\0"))) throw new Error("invalid central attachment launch PATH");
  if (value.flags.host !== value.host) throw new Error("central attachment host mismatch");
  const hasPresenceEnv = Boolean(
    value.env.H2A_NATIVE_PRESENCE_NAME ||
    value.env.H2A_NATIVE_PRESENCE_BINDING ||
    value.env.H2A_NATIVE_PTY_SESSION
  );
  const isLazyAgy = value.host === "agy" && value.lazy === true && value.flags["auto-open"] !== undefined;
  if (isLazyAgy) {
    if (hasPresenceEnv) throw new Error("central lazy agy attachment must not carry native presence environment");
  } else if (!hasNativeCentralIdentity(value.host, value.env)) {
    throw new Error(
      value.host === "claude"
        ? "central Claude attachment requires a native conversation id"
        : `central ${value.host} attachment requires a valid native launch binding`
    );
  }
  if (value.resume !== undefined && typeof value.resume !== "boolean") throw new Error("invalid central resume context");
  if (value.lazy !== undefined && typeof value.lazy !== "boolean") throw new Error("invalid central lazy registration");
  if (value.expectedInstance !== undefined && typeof value.expectedInstance !== "string") throw new Error("invalid central resume identity");
  if (value.shimProcessIdentity) validate("processIdentity", value.shimProcessIdentity);
  return value;
}
