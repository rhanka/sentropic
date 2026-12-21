import { createHash } from "node:crypto";
import fs, { constants as flags } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { H2ASession } from "../../session.js";

const MAX_BYTES = 64 * 1024;
const stat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });
const hash = (value?: string) => value && createHash("sha256").update(value).digest("hex").slice(0, 24);

function batchDigest(ids: readonly string[]) {
  const digest = createHash("sha256");
  for (const id of ids) digest.update(JSON.stringify(id));
  return digest.digest("hex").slice(0, 24);
}

function append(dir: string, line: string) {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(dir) || dir !== resolve(dir) || dir === "/") return;
  const temporary = ["/tmp", "/var/tmp", "/dev/shm", resolve(tmpdir()), process.env.TMP, process.env.TEMP];
  let path = "/";
  for (const part of dir.slice(1).split("/")) {
    path = join(path, part);
    if (temporary.includes(path) || part === ".git") return;
    if (path === dir && !stat(path)) fs.mkdirSync(path, { mode: 0o700 });
    const s = stat(path);
    if (!s?.isDirectory() || (s.uid !== uid && s.uid !== 0) || (s.mode & 0o022) || stat(join(path, ".git"))) return;
    if (path === dir && (s.uid !== uid || (s.mode & 0o7777) !== 0o700)) return;
  }
  const file = join(dir, "wake.jsonl"), backup = file + ".1", lock = file + ".lock";
  const safe = (s: fs.Stats) => s.isFile() && s.uid === uid && s.nlink === 1 && s.size <= MAX_BYTES && (s.mode & 0o7777) === 0o600;
  // Never wait for another reader or race its size check and rotation.
  fs.mkdirSync(lock, { mode: 0o700 });
  try {
    const current = stat(file), previous = stat(backup);
    if ((current && !safe(current)) || (previous && !safe(previous))) return;
    if (current && current.size + line.length > MAX_BYTES) fs.renameSync(file, backup);
    const fd = fs.openSync(file, flags.O_CREAT | flags.O_APPEND | flags.O_WRONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK, 0o600);
    try {
      const s = fs.fstatSync(fd);
      if (safe(s) && s.size + line.length <= MAX_BYTES) fs.writeSync(fd, line);
    } finally { fs.closeSync(fd); }
  } finally { fs.rmdirSync(lock); }
}

type Stage = "route" | "arm" | "poll" | "read-failed" | "retired" | "decision" | "receipt" | "poll-failed";
export type WakeTrace = (stage: Stage, result?: "ok" | "failed" | "refused" | "drive" | "idle" | import("../drive/index.js").DriveGuard, ids?: readonly string[]) => void;

export function createWakeTrace(env: NodeJS.ProcessEnv, central: boolean, row: H2ASession): WakeTrace | undefined {
  const dir = process.env.H2A_WAKE_TRACE_DIR;
  if (!dir) return;
  const binding = env.H2A_NATIVE_PRESENCE_BINDING, targetPresent = !!env.H2A_NATIVE_TARGET_SESSION;
  const role = binding ? (targetPresent ? "wrapper" : "provider") : targetPresent ? "companion" : "provider";
  return (stage, result, ids) => {
    try {
      append(dir, JSON.stringify({
        time: Date.now(), stage, result, role, route: central ? "central" : "standalone", targetPresent,
        launch: hash(binding || env.H2A_NATIVE_PTY_SESSION || row.sessionId), row: hash(row.sessionId),
        instance: hash(row.instance), workspace: hash(row.workspace?.id),
        ids: ids?.length ? batchDigest(ids) : undefined
      }) + "\n");
    } catch { /* best effort, including unsafe paths and concurrent writers */ }
  };
}
