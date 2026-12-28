import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { readProcFrame } from "../local-files/presence.js";

function commandLine(pid: number): string[] {
  return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
}

/** Verify the advertised CLI ancestry and the native wrapper’s bash arguments. */
export function providerLaunch(pid: number, cliPid: number) {
  type Frame = NonNullable<ReturnType<typeof readProcFrame>>;
  const frames = new Map<number, Frame>();
  const read = (id: number, child?: Frame) => {
    if (!Number.isSafeInteger(id) || id <= 1 || frames.has(id)) return;
    const frame = readProcFrame(id, true);
    if (!frame || (child && frame.startTime > child.startTime)) return;
    frames.set(id, frame);
    return frame;
  };
  try {
    const provider = read(pid);
    if (!provider) return;
    let id = provider.ppid;
    let child = provider;
    let cli: Frame | undefined;
    for (let hop = 1; hop < 32; hop++) {
      const frame = read(id, child);
      if (!frame) return;
      if (id === cliPid) {
        cli = frame;
        break;
      }
      id = frame.ppid;
      child = frame;
    }
    if (!cli) return;
    const wrapper = read(cli.ppid, cli);
    if (!wrapper) return;
    const [shell, option, script, , profile, name, binding] = commandLine(cli.ppid);
    if (basename(shell ?? "") !== "bash" || option !== "-lc" || !script?.includes("h2a_run_native_agent") ||
        profile !== "muse" || !name || !binding) return;

    for (const [id, before] of [...frames].reverse()) {
      const after = readProcFrame(id, true);
      if (after?.startTime !== before.startTime || after.ppid !== before.ppid) return;
    }
    return { name, binding, start: provider.startTime };
  } catch { /* Inaccessible procfs leaves the launch unverified. */ }
}
