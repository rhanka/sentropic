import { isSystemTempPath, pathWithin, TEMP_ENV_KEYS } from "./scoped-temp.mjs";
import { execFile } from "node:child_process";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);

type TempReference = { source: string; path: string };
export type TempProcessWitness = {
  pid: number;
  cwd: string | undefined;
  workspace: string | undefined;
  scope: string | undefined;
  references: TempReference[];
};
type TempProcess = { pid: number; command: string; references: TempReference[] };
type TempReport = {
  ok: boolean;
  status: "OK" | "OFFENDERS" | "UNAVAILABLE";
  workspace: string;
  processes: TempProcess[];
  files: string[];
  reason?: string;
};

function absolutePath(value: string): string | undefined {
  const path = value.replace(/ \(deleted\)$/, "");
  return isAbsolute(path) ? path : undefined;
}

export async function registeredLanes(workspace: string): Promise<string[]> {
  try {
    const { stdout } = await git("git", ["--no-optional-locks", "-C", workspace, "worktree", "list", "--porcelain", "-z"], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, timeout: 3_000,
    });
    const roots = stdout.split("\0").filter(field => field.startsWith("worktree ")).map(field => field.slice(9));
    // From a lane (or a subdirectory), keep the attachment boundary. A
    // conductor attached at the primary checkout can inspect its linked lanes.
    return roots[0] === workspace ? roots.slice(1) : [];
  } catch {
    return [];
  }
}

export async function inspectTempUsage(
  workspace: string,
  proc = "/proc",
  observe?: (process: TempProcessWitness) => void,
): Promise<TempReport> {
  const root = await realpath(workspace);
  const report: TempReport = { ok: true, status: "OK", workspace: root, processes: [], files: [] };
  if (process.platform !== "linux") {
    return { ...report, ok: false, status: "UNAVAILABLE", reason: "Process inspection requires Linux procfs." };
  }
  let entries: string[];
  try {
    entries = await readdir(proc);
  } catch {
    return { ...report, ok: false, status: "UNAVAILABLE", reason: "Cannot read procfs." };
  }
  const roots = [root, ...await registeredLanes(root)];
  const inScope = (path: string | undefined) => Boolean(path && roots.some(dir => pathWithin(dir, path)));
  const files = new Set(roots.filter(isSystemTempPath));
  const candidates = entries.filter(entry => /^[1-9][0-9]*$/.test(entry));
  let hostTemp: Awaited<ReturnType<typeof stat>> | undefined;
  const processes = new Map<number, {
    parent: number; scoped: boolean; directory: string; cwd: string | undefined; environment: Map<string, string>;
  }>();
  for (const entry of candidates) {
    const directory = join(proc, entry);
    try {
      const owner = await stat(directory);
      if (owner.uid !== process.getuid?.()) continue;
      const [rawCwd, rawEnv, info] = await Promise.all([
        readlink(join(directory, "cwd")).catch(() => ""),
        readFile(join(directory, "environ"), "utf8").catch(() => ""),
        readFile(join(directory, "stat"), "utf8"),
      ]);
      const cwd = absolutePath(rawCwd);
      const environment = new Map<string, string>();
      for (const value of rawEnv.split("\0")) {
        const equals = value.indexOf("=");
        const key = value.slice(0, equals);
        if (key === "H2A_TEMP_WORKSPACE" || key === "H2A_TEMP_SCOPE" || key === "HOME" ||
            key === "H2A_ATTACH_RESET_RECEIPT" || TEMP_ENV_KEYS.includes(key)) {
          environment.set(key, value.slice(equals + 1));
        }
      }
      const parent = Number(info.slice(info.lastIndexOf(")") + 2).split(" ")[1]);
      const tagged = absolutePath(environment.get("H2A_TEMP_WORKSPACE") ?? "");
      processes.set(Number(entry), { parent, scoped: inScope(cwd) || inScope(tagged), directory, cwd, environment });
    } catch {
      // The process can exit while the snapshot is being collected.
    }
  }
  for (const [pid, process] of processes) {
    let ancestor = processes.get(process.parent);
    const seen = new Set([pid, process.parent]);
    while (!process.scoped && ancestor) {
      if (ancestor.scoped) {
        process.scoped = true;
        break;
      }
      if (seen.has(ancestor.parent)) break;
      seen.add(ancestor.parent);
      ancestor = processes.get(ancestor.parent);
    }
    if (!process.scoped) continue;

    const references: TempReference[] = [];
    const add = (source: string, value: string | undefined) => {
      const path = absolutePath(value ?? "");
      if (!path || !isSystemTempPath(path)) return;
      if (!references.some(ref => ref.source === source && ref.path === path)) references.push({ source, path });
    };
    add("cwd", process.cwd);
    add("HOME", process.environment.get("HOME"));
    add("attach-receipt", process.environment.get("H2A_ATTACH_RESET_RECEIPT"));
    for (const key of TEMP_ENV_KEYS) add(key, process.environment.get(key));

    const [command, fds, maps] = await Promise.all([
      readFile(join(process.directory, "comm"), "utf8").catch(() => ""),
      readdir(join(process.directory, "fd")).catch(() => [] as string[]),
      readFile(join(process.directory, "maps"), "utf8").catch(() => ""),
    ]);
    for (const fd of fds) add("fd", await readlink(join(process.directory, "fd", fd)).catch(() => ""));
    for (const line of maps.split("\n")) add("mapping", /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line)?.[1]);
    if (references.length) {
      if (proc === "/proc") {
        hostTemp ??= await stat("/tmp").catch(() => undefined);
        const processTemp = await stat(join(process.directory, "root", "tmp")).catch(() => undefined);
        if (hostTemp && processTemp && (processTemp.dev !== hostTemp.dev || processTemp.ino !== hostTemp.ino)) continue;
      }
      for (const { source, path } of references) {
        if (source === "cwd" || source === "fd" || source === "mapping") files.add(path);
      }
      report.processes.push({ pid, command: command.trim(), references });
      observe?.({
        pid, cwd: process.cwd, workspace: absolutePath(process.environment.get("H2A_TEMP_WORKSPACE") ?? ""),
        scope: process.environment.get("H2A_TEMP_SCOPE"), references,
      });
    }
  }
  report.files = [...files].sort();
  report.processes.sort((a, b) => a.pid - b.pid);
  if (report.files.length || report.processes.length) {
    report.ok = false;
    report.status = "OFFENDERS";
  }
  return report;
}
