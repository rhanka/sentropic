import { accessSync, constants, existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Vibe fleet gate.
 *
 * The station admits a fixed number of parallel Vibe lanes and an external
 * janitor script arbitrates them (FIFO, exit 75 when its wait times out). h2a
 * launches Vibe directly, so a configured gate must wrap every launch.
 *
 * - the gate path comes from `VIBE_GATE` or `h2a.vibeGate` (the environment
 *   wins); absent by default, which keeps the current behaviour unchanged;
 * - it is invoked as `<gate> <vibe command> [vibe args…]`, so the prompt file
 *   PATH rides argv and its CONTENT stays in the file;
 * - exit 75 is its wait timeout: a typed `vibe-gate-timeout` refusal that is
 *   never retried (a retry would queue the same lane again).
 */

export const VIBE_GATE_ENV = "VIBE_GATE";
export const VIBE_GATE_TIMEOUT_EXIT = 75;
export const VIBE_GATE_TIMEOUT_CODE = "vibe-gate-timeout";

/** Absolute path of the configured gate, or a reason why it cannot be used. */
export function readyVibeGate(path: string): { path: string; reason?: string } {
  const absolute = resolve(path);
  try {
    // X_OK alone accepts a traversable directory: the check would pass and the
    // spawn would then fail after the run tree existed, instead of refusing
    // before anything is created.
    if (!lstatSync(absolute).isFile()) throw new Error("not a regular file");
    accessSync(absolute, constants.X_OK);
    return { path: absolute };
  } catch {
    return { path: absolute, reason: "the configured Vibe gate is not an executable file" };
  }
}

/** Configured gate for this process: `VIBE_GATE` wins over `h2a.vibeGate`. */
export function resolveVibeGate(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const fromEnv = env[VIBE_GATE_ENV]?.trim();
  if (fromEnv) return fromEnv;
  // Same config file the rest of h2a reads; unreadable means "no gate", never a
  // blocked launch. Kept node-only so the runtime mirror stays import-free.
  const home = env["REMOTE_CLI_CONFIG_HOME"] ?? env["HOME"] ?? homedir();
  const parent = join(home, ".config", "sentropic");
  try {
    const path = join(parent, existsSync(join(parent, "h2a")) ? "h2a" : "remote-cli", "config.json");
    const { h2a } = JSON.parse(readFileSync(path, "utf8")) as { h2a?: { vibeGate?: string } };
    return h2a?.vibeGate?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The command to spawn: the gate wrapping the exact Vibe argv, or Vibe itself. */
export function vibeGateCommand(gate: string | undefined, command: string, args: readonly string[]): { command: string; args: string[] } {
  return gate === undefined ? { command, args: [...args] } : { command: gate, args: [command, ...args] };
}
