/**
 * Reaping ORPHANED identity workers — the ones a DEAD central left behind.
 *
 * Storm 1 makes a worker exit with its parent, but a central killed with SIGKILL
 * can leave one behind: a V8 heap in a systemd scope nobody will tear down. The
 * tempting cleanup is to stop that scope, and that is the disaster this module
 * avoids: an agent lane started from inside a central scope (claude, codex, agy,
 * muse, vibe) lands in that SAME scope, and `systemctl stop` SIGKILLs it. So
 * never signal a scope or a group, and name a pid only when its ARGV is an h2a
 * identity worker AND its cgroup is the scope of a central proved not alive.
 * The planner is pure; the reaper is the only effect, one pid at a time.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";

/**
 * The argv path of an h2a identity worker: an h2a `dist` directory must precede
 * it, so a stray `worker.js` never matches.
 */
export const IDENTITY_WORKER_ARGV_PATH = "runtime/identity/worker.js";

/** Not a zombie, not dead: a `/proc/<pid>/stat` state that still costs memory. */
const aliveState = (state: string | undefined): boolean => state !== undefined && !"ZX".includes(state);

/** A central scope unit, as `central-scope.js` names it. */
const CENTRAL_SCOPE = /^h2a-mcp-central-(?:\d+-[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+)\.scope$/;

/** Why a process was kept. Typed because an unauditable rejection is a bug. */
export type KeptReason =
  | "not_identity_worker"
  | "no_central_scope"
  | "central_alive"
  | "unknown_central"
  | "already_exited"
  | "not_alive"
  | "other_uid"
  | "pid_reused";

export interface ProcTableEntry {
  readonly pid: number;
  /** `/proc/<pid>/stat` state letter; "Z" means already exited. */
  readonly state: string;
  /** The full argv, `argv[0]` first. */
  readonly argv: readonly string[];
  /** `/proc/<pid>/cgroup`, any controller line. */
  readonly cgroup: string;
  /** The REAL uid that owns the process, or undefined when unreadable. */
  readonly uid?: number;
  /** Field 22 of `/proc/<pid>/stat`: the defending identity against pid reuse. */
  readonly startTime?: number;
}

export interface OrphanReapPlan {
  /** Identity workers of dead centrals, in table order. Nothing else, ever. */
  readonly reap: readonly number[];
  /** Everything refused, with its reason, so an operator can audit the run. */
  readonly kept: ReadonlyArray<{ pid: number; reason: KeptReason }>;
}

/**
 * The central scope named by `/proc/<pid>/cgroup`. The kernel writes one line
 * per controller — `0::/user.slice/.../h2a-mcp-central-4100-aa.scope` — so the
 * line is split off, its `N:controller:` prefix removed and only then walked
 * path segment by segment. Reading it as one string never matches.
 */
export function centralScopeOf(cgroup: string): string | undefined {
  if (typeof cgroup !== "string") return undefined;
  for (const line of cgroup.split(/\r?\n/)) {
    const path = line.replace(/^\d+:[^:]*:/, "").trim();
    if (!path) continue;
    const segment = path.split("/").find((part) => part.endsWith(".scope") && CENTRAL_SCOPE.test(part));
    if (segment) return segment;
  }
  return undefined;
}

export function centralPidOf(scope: string): number | undefined {
  // `h2a-mcp-central-<pid>-<hex>.scope` and the handover form
  // `h2a-mcp-central-t<epoch>-a<attempt>-<pid>-<hex>.scope` both end in the pid.
  const match = /^h2a-mcp-central-(?:t\d+-a\d+-)?(\d+)-[A-Za-z0-9_.-]+\.scope$/.exec(scope);
  const pid = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Is this argument the h2a identity worker entrypoint? */
function isWorkerScriptPath(arg: unknown): boolean {
  if (typeof arg !== "string") return false;
  const marker = `/${IDENTITY_WORKER_ARGV_PATH}`;
  const at = arg.lastIndexOf(marker);
  if (at < 0 || at + marker.length !== arg.length) return false;
  return /\/dist(?:-[1-9][0-9]*)?$/.test(arg.slice(0, at));
}

/**
 * Is this process an h2a identity worker, by argv? The worker is `node <dist>/
 * runtime/identity/worker.js`: `argv[0]` must be a node executable and the
 * worker script the first NON-OPTION argument. Matching the path anywhere in
 * argv would SIGKILL an agent lane that merely carries it in its arguments.
 */
export function isIdentityWorkerArgv(argv: readonly string[]): boolean {
  if (!Array.isArray(argv) || argv.length < 2) return false;
  const executable = typeof argv[0] === "string" ? argv[0].toLowerCase() : "";
  if (!/(?:^|\/)node(?:\.exe)?$/.test(executable) && !/(?:^|\/)nodejs$/.test(executable)) return false;
  for (const arg of argv.slice(1)) {
    if (typeof arg !== "string") return false;
    if (arg.startsWith("-")) continue;
    return isWorkerScriptPath(arg);
  }
  return false;
}

/** Is this argv an h2a CLI (`bin.js`/`cli.js` or the installed `h2a`)? */
export function isCentralArgv(argv: readonly string[]): boolean {
  if (!Array.isArray(argv)) return false;
  return argv.some((arg) => typeof arg === "string" && (/\/(?:bin|cli)\.js$/.test(arg) || /\/h2a$/.test(arg)));
}

/** The centrals alive right now, from the table itself. */
export function liveCentralPids(table: readonly ProcTableEntry[], uid?: number): Set<number> {
  const live = new Set<number>();
  for (const entry of table) {
    if (uid !== undefined && entry.uid !== undefined && entry.uid !== uid) continue;
    if (aliveState(entry.state) && isCentralArgv(entry.argv)) live.add(entry.pid);
  }
  return live;
}

/**
 * Field 22 of `/proc/<pid>/stat`: the process start time, in clock ticks.
 *
 * The command name in parentheses may itself contain a space and a `)`, so the
 * fields are counted from the LAST `") "`, and state (#3) is the first of them:
 * starttime is then the 20th after it, i.e. 21 counted from 1.
 */
export function statStartTime(stat: string): number | undefined {
  const at = stat.lastIndexOf(") ");
  if (at < 0) return undefined;
  const startTime = Number(stat.slice(at + 2).split(" ")[19]);
  return Number.isSafeInteger(startTime) && startTime >= 0 ? startTime : undefined;
}

/** Decide what may be reaped. PURE: no signal, no `systemctl`, no clock. */
export function planOrphanIdentityWorkerReap(
  table: readonly ProcTableEntry[],
  options: {
    readonly liveCentrals: ReadonlySet<number>;
    readonly isAlive: (pid: number) => boolean;
    /** The current user, when the caller knows it. Any other uid is refused. */
    readonly uid?: number;
  }
): OrphanReapPlan {
  const reap: number[] = [];
  const kept: Array<{ pid: number; reason: KeptReason }> = [];
  // The central owning a scope, from the table itself: its starttime is what
  // proves the scope is still the dead central's and not a reused pid's.
  const centralStartTimes = new Map<number, number | undefined>();
  for (const entry of table) {
    if (!isCentralArgv(entry.argv)) continue;
    const scope = centralScopeOf(entry.cgroup);
    const pid = scope === undefined ? undefined : centralPidOf(scope);
    if (pid !== undefined && pid === entry.pid && !centralStartTimes.has(pid)) {
      centralStartTimes.set(pid, entry.startTime);
    }
  }
  for (const entry of table) {
    const refuse = (reason: KeptReason): void => { kept.push({ pid: entry.pid, reason }); };
    if (!isIdentityWorkerArgv(entry.argv)) { refuse("not_identity_worker"); continue; }
    if (!aliveState(entry.state)) { refuse("already_exited"); continue; }
    // Another account's process is not ours to signal, however it is named.
    if (options.uid !== undefined && entry.uid !== options.uid) { refuse("other_uid"); continue; }
    const scope = centralScopeOf(entry.cgroup);
    if (!scope) { refuse("no_central_scope"); continue; }
    // A generation-named scope carries no pid: refuse rather than guess whose it is.
    const centralPid = centralPidOf(scope);
    if (centralPid === undefined) { refuse("unknown_central"); continue; }
    if (options.liveCentrals.has(centralPid)) { refuse("central_alive"); continue; }
    // A worker cannot predate the central it belongs to. When it does, the pid
    // was reused: this process is a child of whoever holds that pid NOW.
    const centralStartTime = centralStartTimes.get(centralPid);
    if (entry.startTime !== undefined && centralStartTime !== undefined && entry.startTime < centralStartTime) {
      refuse("pid_reused");
      continue;
    }
    if (!options.isAlive(entry.pid)) { refuse("not_alive"); continue; }
    reap.push(entry.pid);
  }
  return { reap, kept };
}

/** The uid that owns a pid, from its `/proc/<pid>` directory. */
function procUid(pid: number, statSync: (path: string) => { uid: number }): number | undefined {
  try { return statSync(`/proc/${pid}`).uid; } catch { return undefined; }
}

/** Read the process table from `/proc`, skipping what cannot be read. */
export function readProcTable(
  readdir: (path: string) => readonly string[] = readdirSync,
  readFile: (path: string, encoding: "utf8") => string = readFileSync,
  statSync: (path: string) => { uid: number } = statSyncDefault
): ProcTableEntry[] {
  let names: readonly string[];
  try { names = readdir("/proc"); } catch { return []; }
  const table: ProcTableEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const raw = String(readFile(`/proc/${pid}/stat`, "utf8"));
      const state = procState(raw);
      if (state === undefined) continue;
      const startTime = statStartTime(raw);
      const argv = String(readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
      const uid = procUid(pid, statSync);
      table.push({
        pid, state, argv, cgroup: String(readFile(`/proc/${pid}/cgroup`, "utf8")),
        ...(uid !== undefined ? { uid } : {}),
        ...(startTime !== undefined ? { startTime } : {})
      });
    } catch { continue; }
  }
  return table;
}

const statSyncDefault = (path: string): { uid: number } => statSync(path);

/** The `/proc/<pid>/stat` state letter, or undefined when the pid is gone. */
function procState(stat: string): string | undefined {
  const at = stat.lastIndexOf(") ");
  return at < 0 ? undefined : stat.slice(at + 2, at + 3);
}

/** Is a pid still there, and not already exited? */
export function pidAlive(pid: number): boolean {
  try { return aliveState(procState(readFileSync(`/proc/${pid}/stat`, "utf8"))); } catch { return false; }
}

/** One process, as re-observed immediately before a signal (TOCTOU guard). */
export interface ProcIdentity {
  readonly pid: number;
  readonly argv: readonly string[];
  readonly uid?: number;
  readonly startTime?: number;
}

/** The identity of a live pid right now, or undefined when it is gone. */
export function observeProc(pid: number, readFile = readFileSync as (path: string, encoding: "utf8") => string): ProcIdentity | undefined {
  try {
    const raw = String(readFile(`/proc/${pid}/stat`, "utf8"));
    if (!aliveState(procState(raw))) return undefined;
    const argv = String(readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
    const startTime = statStartTime(raw);
    const uid = procUid(pid, statSyncDefault);
    return { pid, argv, ...(uid !== undefined ? { uid } : {}), ...(startTime !== undefined ? { startTime } : {}) };
  } catch { return undefined; }
}

export interface IdentityWorkerReapOutcome {
  /** Pids signalled, in order, and pids whose signal failed. Both reported. */
  readonly reaped: readonly number[];
  readonly failed: readonly number[];
  /** Planned pids whose identity changed between the scan and the signal. */
  readonly changed: readonly number[];
}

/**
 * Reap the workers of DEAD centrals: the plan, then one SIGKILL per planned pid.
 * Failures are logged and counted, never thrown — this runs beside a starting
 * central and must not prevent it from serving.
 *
 * A `/proc` scan is a snapshot, and a pid can be recycled between it and the
 * signal. So every planned pid is RE-OBSERVED immediately before `kill` and must
 * still be the same process — same uid, same starttime, same worker argv. A pid
 * that cannot be re-proved is left alone and reported as `changed`.
 */
export function reapOrphanIdentityWorkers(options: {
  readonly liveCentrals?: ReadonlySet<number>;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly log?: (line: string) => void;
  readonly table?: readonly ProcTableEntry[];
  readonly alive?: (pid: number) => boolean;
  /** The user whose processes may be touched. Defaults to the current one. */
  readonly uid?: number;
  /** The pre-signal re-observation. Overridable for tests only. */
  readonly recheck?: (pid: number) => ProcIdentity | undefined;
}): IdentityWorkerReapOutcome {
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  const uid = options.uid ?? currentUid();
  const table = options.table ?? readProcTable();
  const planned = new Map(table.map((entry) => [entry.pid, entry]));
  const plan = planOrphanIdentityWorkerReap(table, {
    // The starting central is always its own live central: never reap our own.
    liveCentrals: new Set([...(options.liveCentrals ?? liveCentralPids(table, uid)), process.pid]),
    isAlive: options.alive ?? pidAlive,
    ...(uid !== undefined ? { uid } : {})
  });
  const recheck = options.recheck ?? observeProc;
  const reaped: number[] = [];
  const failed: number[] = [];
  const changed: number[] = [];
  for (const pid of plan.reap) {
    const before = planned.get(pid);
    const now = recheck(pid);
    if (before === undefined || now === undefined || !sameWorker(before, now, uid)) {
      changed.push(pid);
      options.log?.(`identity worker reap: pid ${pid} is no longer the scanned worker; not signalled`);
      continue;
    }
    try {
      kill(pid, "SIGKILL");
      reaped.push(pid);
      options.log?.(`identity worker reap: killed orphaned worker pid ${pid} (its central is dead)`);
    } catch (error) {
      failed.push(pid);
      options.log?.(`identity worker reap: could not kill pid ${pid}: ${(error as Error).message}`);
    }
  }
  return { reaped, failed, changed };
}

/** The current user, or undefined where the platform has no uids. */
function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** The same process, judged on what cannot be recycled: uid, start and argv. */
function sameWorker(before: ProcTableEntry, now: ProcIdentity, uid: number | undefined): boolean {
  if (uid !== undefined && now.uid !== uid) return false;
  if (before.startTime !== undefined && now.startTime !== undefined && before.startTime !== now.startTime) return false;
  return isIdentityWorkerArgv(now.argv);
}
