import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { H2ASession } from "../../session.js";
import { readPidNamespaceId } from "../handover/proc-identity.js";
import { readKernelBootId, readProcFrame } from "../local-files/presence.js";

function readOwner(path: string, uid: number, bootId: string, pidNamespace: string) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== uid || (info.mode & 0o7777) !== 0o600 || info.size > 4096) return;
      const owner = JSON.parse(readFileSync(fd, "utf8"));
      if (owner?.bootId !== bootId || !Number.isSafeInteger(owner.pid) || owner.pid <= 1 ||
          !Number.isSafeInteger(owner.startTime) || owner.startTime <= 0 ||
          owner.pidNamespace !== pidNamespace) return;
      const socket = lstatSync(path.slice(0, -".owner".length));
      if (!socket.isSocket() || socket.uid !== uid || !Number.isSafeInteger(owner.dev) ||
          !Number.isSafeInteger(owner.ino) || socket.dev !== owner.dev || socket.ino !== owner.ino) return;
      const current = lstatSync(path);
      if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeMs !== info.ctimeMs) return;
      return { pid: owner.pid as number, startTime: owner.startTime as number, dev: socket.dev, ino: socket.ino,
        ownerDev: info.dev, ownerIno: info.ino, ownerChangedAt: info.ctimeMs };
    } finally {
      closeSync(fd);
    }
  } catch { /* A stale or unreadable sidecar does not identify a keeper. */ }
}

function readTerminal(pid: number, uid: number): string | undefined {
  const file = `/proc/${pid}/environ`;
  if (statSync(file).uid !== uid) return;
  const bytes = readFileSync(file);
  try {
    const key = Buffer.from("H2A_NATIVE_PTY_SESSION=");
    let terminal: string | undefined;
    for (let offset = 0; offset < bytes.length;) {
      const end = bytes.indexOf(0, offset);
      if (end < 0) return;
      if (end - offset >= key.length && bytes.subarray(offset, offset + key.length).equals(key)) {
        if (terminal !== undefined || end - offset - key.length > 255) return;
        terminal = bytes.toString("utf8", offset + key.length, end);
      }
      offset = end + 1;
    }
    if (terminal && /^h2a-[A-Za-z0-9][A-Za-z0-9._:~-]{0,250}$/.test(terminal) && terminal === terminal.trim()) return terminal;
  } finally {
    bytes.fill(0);
  }
}

function matchesBirth(row: H2ASession, startTime: number): boolean {
  if (row.startTime !== undefined) return row.startTime === startTime;
  const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
  // Linux procfs exports starttime in USER_HZ (100 ticks per second).
  return boot !== null && Number(boot[1]) > 0 && Number(boot[1]) * 1000 + startTime * 10 <= Date.parse(row.startedAt) + 1000;
}

/** Prove the elected row's terminal with filesystem reads only. */
export function keeperTerminal(row: H2ASession): { terminal: string } | { reason: string } {
  const uid = process.geteuid?.();
  const bootId = readKernelBootId();
  const rowUnverified = { reason: "terminal-row-unverified" };
  const keeperUnverified = { reason: "terminal-keeper-unverified" };
  const pidNamespace = readPidNamespaceId();
  if (uid === undefined || !bootId || row.bootId !== bootId || row.mirroredAt !== undefined ||
      row.state !== "live" || row.pid === undefined || !Number.isSafeInteger(row.pid) || row.pid <= 1) return rowUnverified;
  if (!pidNamespace) return keeperUnverified;

  try {
    const frame = (pid: number) => statSync(`/proc/${pid}`).uid === uid ? readProcFrame(pid, true) : undefined;
    const first = frame(row.pid);
    if (!first || !matchesBirth(row, first.startTime)) return rowUnverified;
    const explicit = process.env.H2A_NATIVE_SOCKET;
    const runtime = process.env.XDG_RUNTIME_DIR;
    const directory = explicit && isAbsolute(explicit) ? dirname(explicit)
      : join(runtime && isAbsolute(runtime) ? runtime : `/run/user/${uid}`, "h2a-nt");
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700) return keeperUnverified;
    const owners = readdirSync(directory).filter(name => name.endsWith(".sock.owner")).flatMap(name => {
      const path = join(directory, name);
      const owner = readOwner(path, uid, bootId, pidNamespace);
      return owner ? [{ path, owner }] : [];
    });
    if (!owners.length) return keeperUnverified;

    const frames = [{ pid: row.pid, ...first }];
    for (let depth = 1; depth < 32; depth++) {
      const child = frames[frames.length - 1];
      const pid = child.ppid;
      if (pid <= 1 || frames.some(previous => previous.pid === pid)) break;
      const parent = frame(pid);
      if (!parent || parent.startTime > child.startTime) break;
      frames.push({ pid, ...parent });
      const keeper = owners.find(({ owner }) => owner.pid === pid && owner.startTime === parent.startTime);
      if (!keeper) continue;

      const terminal = readTerminal(child.pid, uid);
      const currentOwner = readOwner(keeper.path, uid, bootId, pidNamespace);
      const currentDir = lstatSync(directory);
      if (JSON.stringify(currentOwner) !== JSON.stringify(keeper.owner) ||
          currentDir.dev !== info.dev || currentDir.ino !== info.ino ||
          currentDir.uid !== uid || (currentDir.mode & 0o7777) !== 0o700) return keeperUnverified;
      for (const before of frames.reverse()) {
        const after = frame(before.pid);
        if (after?.startTime !== before.startTime || after.ppid !== before.ppid) return { reason: "terminal-ancestry-changed" };
      }
      if (readKernelBootId() !== bootId) return rowUnverified;
      return terminal ? { terminal } : { reason: "terminal-session-unverified" };
    }
    return keeperUnverified;
  } catch {
    return { reason: "terminal-evidence-unreadable" };
  }
}
