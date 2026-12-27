// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import type { CaptureExecutable } from "./launch-context.js";

export const bootId = async () => (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
export async function processStamp(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const directory = `/proc/${pid}`;
  try {
    const [before, raw] = await Promise.all([lstat(directory), readFile(`${directory}/stat`, "utf8")]);
    const after = await lstat(directory);
    if (before.ino !== after.ino || before.uid !== after.uid) return null;
    const [state, parent, group, , tty, foreground, ...rest] = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    const start = rest[13];
    return start && /^\d+$/.test(start) ? {
      uid: before.uid, start, state, parent: Number(parent), group: Number(group),
      tty: Number(tty), foreground: Number(foreground),
    } : null;
  } catch { return null; }
}

export async function descends(pid: number, ancestor: number, uid: number) {
  for (let depth = 0; depth <= 64; depth++) {
    const stamp = await processStamp(pid);
    if (!stamp || stamp.uid !== uid || ["Z", "X"].includes(stamp.state!)) return false;
    if (pid === ancestor) return true;
    pid = stamp.parent;
  }
  return false;
}

export async function executableMatches(pid: number, executable: CaptureExecutable, cwd: string) {
  try {
    const path = await readlink(`/proc/${pid}/exe`);
    if (await readlink(`/proc/${pid}/cwd`) !== cwd) return false;
    if (!executable.interpreter) return path === executable.path;
    if (path !== executable.interpreter.path) return false;
    const args = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
    return args[executable.interpreter.entryIndex] === executable.path && await realpath(executable.path) === executable.path;
  } catch { return false; }
}

export const spawnCapture: NonNullable<import("./launch-context.js").RemoteCaptureContext["spawn"]> =
  (executable, argv, options) => {
    const child = spawn(executable, argv, options);
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    return { pid: child.pid, done };
  };
