/**
 * Durable, path/machine-independent workspace id derived from git history.
 *
 * DESIGN:
 *  - The pure function `computeDurableWorkspaceId` is I/O-free and unit-testable
 *    with no filesystem dependency.
 *  - The I/O function `durableWorkspaceId` runs git commands (execFileSync) and
 *    returns undefined on any error (git absent / not a repo / command failure).
 *  - `durableWorkspaceIdAsync` is every central path: async git on ONE deadline for
 *    the whole derivation, coalesced callers, fail-closed on an unreadable repository,
 *    served from a bounded cache keyed on a git stamp the id cannot outlive.
 *  - The core package (@sentropic/h2a) stays pure — no git/fs is added there.
 *
 * DERIVATION (pinned with track):
 *   workspaceId = "ws:" + sha256hex( rootCommitSHA + "\n" + worktreeRelPath )
 *
 *   rootCommitSHA : all root commits from the pinned `git log` rule in
 *                   enrolment-client/durable-workspace-id.ts (`--max-parents=0`
 *                   with the `Rewritten-From:` trailer field), parsed by the
 *                   shared `parseRootCommits`: exactly one trailer value of 40
 *                   or 64 lowercase hex digits stands in for the rewritten root's own
 *                   id (or for a shallow clone's boundary commit), then deduped,
 *                   sorted ascending, joined with ",". Invariant across
 *                   clones / paths / machines, and across history rewrites.
 *                   The cache stamp needs no trailer term: the trailer lives in
 *                   the commit message, so any rewrite changes the HEAD sha the
 *                   stamp already covers.
 *
 *   worktreeRelPath: "" for the main worktree; the worktree NAME (basename of
 *                   the .git/worktrees/<name> dir) for a linked worktree.
 *                   Contains no absolute path.
 */

import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { deriveWorkspaceId } from "../../identity.js";
import { parseRootCommits, ROOT_COMMITS_LOG_ARGS } from "../../../../enrolment-client/durable-workspace-id.js";
export { resolveLocalRepoBinding, type LocalRepoBinding } from "../onboarding-core.js";

function readMachineId(): string {
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = readFileSync(path, "utf8").trim();
      if (id) return id;
    } catch { /* try the next source */ }
  }
  return hostname() || "unknown-machine";
}

/** Reconstruct the rc.11 id from a canonical local workspace path. */
export function legacyPathWorkspaceId(path: string): string {
  return deriveWorkspaceId({ machineId: readMachineId(), path });
}

/** Resolve the workspace identity used by local presence and path-based governance. */
export function resolveLocalWorkspace(path: string, workspaceHint?: string): { id: string; path: string } {
  try { path = realpathSync(path); } catch { /* retain the supplied path */ }
  const id = durableWorkspaceId(path) ?? workspaceHint ?? legacyPathWorkspaceId(path);
  return { id, path };
}

export async function resolveLocalWorkspaceAsync(path: string, workspaceHint?: string, options?: { timeoutMs?: number }): Promise<{ id: string; path: string }> {
  try { path = realpathSync(path); } catch { /* retain the supplied path */ }
  return { id: (await durableWorkspaceIdAsync(path, options)) ?? workspaceHint ?? legacyPathWorkspaceId(path), path };
}

// ---------------------------------------------------------------------------
// Pure (unit-testable, no I/O)
// ---------------------------------------------------------------------------

/**
 * Compute the durable workspace id from pre-fetched git values.
 *
 * @param rootCommitSHA All root commit SHAs, sorted ascending, joined with ","
 *                      (single root is the single SHA).
 * @param worktreeRelPath "" for the main worktree; the worktree name for a
 *                        linked worktree.
 * @returns "ws:" + sha256hex(rootCommitSHA + "\n" + worktreeRelPath)
 */
export function computeDurableWorkspaceId(
  rootCommitSHA: string,
  worktreeRelPath: string
): string {
  const payload = rootCommitSHA + "\n" + worktreeRelPath;
  const hash = createHash("sha256").update(payload, "utf8").digest("hex");
  return "ws:" + hash;
}

// ---------------------------------------------------------------------------
// I/O (git commands; the synchronous path never throws)
// ---------------------------------------------------------------------------

const DURABLE_GIT_TIMEOUT_MS = 5000, DURABLE_WORKSPACE_CACHE_MAX = 128, DURABLE_WORKSPACE_CACHE_TTL_MS = 30_000;
const durableWorkspaceCache = new Map<string, { id: string; stamp: string; expiresAt: number }>();
const durableWorkspaceInflight = new Map<string, Promise<string | undefined>>();

/** A readable repository we could not read: answer an error, never a path-derived id
 * no peer, conductor or election ever reads (review #947 B4). */
export class DurableWorkspaceIdError extends Error {
  constructor(path: string, cause: unknown) { super(`durable workspace id unavailable for ${path}: ${cause instanceof Error ? cause.message : String(cause)}`); this.name = "DurableWorkspaceIdError"; }
}

/** Bumped by every clear: a derivation that started before one keeps its id but stores
 * nothing, so a cleared cache is never repopulated with a pre-clear value (B3). */
let durableCacheGeneration = 0;

export function clearDurableWorkspaceIdState(): void { durableCacheGeneration += 1; durableWorkspaceCache.clear(); durableWorkspaceInflight.clear(); }

/** `GIT_*` environment that moves the repository out of the plain-directory model: which
 * repository git discovers, and which objects it reads. */
const GIT_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_REPLACE_REF_BASE", "GIT_NO_REPLACE_OBJECTS", "GIT_GRAFT_FILE"] as const;

/** Name AND value, so `GIT_DIR=x` and `GIT_CEILING_DIRECTORIES=x` are different identities (M1). */
const gitEnv = (): string => GIT_ENV_KEYS.map((name) => process.env[name] ? `${name}=${process.env[name]}` : "").filter(Boolean).join("\0");

/** Cache identity of a path: the `GIT_*` overrides change what git answers for it (M2). */
function durableCacheKey(resolvedCwd: string): string { return `${resolvedCwd}\n${gitEnv()}`; }

/** dev:ino:mtime:size — a repository recreated at the same path changes it. */
function fsIdent(path: string): string { try { const s = statSync(path); return `${s.dev}:${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return "none"; } }

/** HEAD's ref as a SHA: the loose ref first (git resolves those first, and a linked
 * worktree's own refs live in its git dir), then `packed-refs`, whose rows are
 * `<sha> <ref>` under `#` headers and `^` peel lines. "" while unborn (B1/M2). */
function readRef(commonDir: string, gitDir: string, ref: string): string {
  for (const base of [gitDir, commonDir]) {
    try { return readFileSync(join(base, ref), "utf8").trim(); } catch { /* packed or unborn */ }
  }
  try {
    for (const row of readFileSync(join(commonDir, "packed-refs"), "utf8").split(/\r?\n/)) {
      if (row === "" || row[0] === "#" || row[0] === "^") continue;
      const space = row.indexOf(" ");
      if (space > 0 && row.slice(space + 1).trim() === ref) return row.slice(0, space);
    }
  } catch { /* no packed-refs */ }
  return "";
}

/** Git's own "this directory IS a repository" test, which a bare repository passes
 * with no `.git` entry for the walk to find (B2). */
function isGitDir(dir: string): boolean {
  try { return statSync(join(dir, "objects")).isDirectory() && statSync(join(dir, "refs")).isDirectory() && statSync(join(dir, "HEAD")).isFile(); } catch { return false; }
}

/** Repository identity a cached id must never outlive (B1): the git dirs' and
 * `packed-refs` filesystem identity, HEAD, and its ref resolved from loose OR packed.
 * `nogit`: no repository (the legacy path id is the documented answer). null: `GIT_*`
 * puts the repository out of reach, so cache nothing and claim nothing (M2). A readable
 * repository WITH commits gets no exemption from failing closed (B4). */
function durableGitStamp(resolvedCwd: string): string | null { if (gitEnv() !== "") return null;
  try {
    let dir = resolvedCwd, gitDir: string | undefined;
    // Git stops discovery at a filesystem boundary (CI sandbox mounts its workspaces),
    // so a walk that climbs past one disagrees with git about being in a repository.
    const dev = statSync(resolvedCwd).dev;
    for (;;) {
      const candidate = join(dir, ".git");
      try { gitDir = statSync(candidate).isFile() ? resolvePath(dir, /^gitdir:\s*(.+)$/m.exec(readFileSync(candidate, "utf8"))?.[1]?.trim() ?? "") : candidate; break; }
      catch {
        if (isGitDir(dir)) { gitDir = dir; break; }
        const up = dirname(dir); if (up === dir || statSync(up).dev !== dev) break; dir = up;
      }
    }
    if (!gitDir) return "nogit";
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim(), ref = head.startsWith("ref:") ? head.slice(4).trim() : "";
    let commonDir = gitDir; try { const common = readFileSync(join(gitDir, "commondir"), "utf8").trim(); if (common) commonDir = resolvePath(gitDir, common); } catch { /* main worktree */ }
    const sha = ref === "" ? "" : readRef(commonDir, gitDir, ref);
    return `${gitDir}\n${commonDir}\n${fsIdent(gitDir)}\n${fsIdent(commonDir)}\n${head}\n${sha}\n${fsIdent(join(commonDir, "packed-refs"))}${ref !== "" && sha === "" ? "\nunborn" : ""}`;
  } catch { return null; }
}

/** Serve `key` only while the repository still carries its stamp, newest-used last so the
 * bound evicts the coldest entry (B1/M2). */
function durableCacheGet(key: string, stamp: string | null): string | undefined {
  const entry = durableWorkspaceCache.get(key);
  if (!entry || stamp === null || entry.stamp !== stamp || Date.now() >= entry.expiresAt) { durableWorkspaceCache.delete(key); return undefined; }
  durableWorkspaceCache.delete(key); durableWorkspaceCache.set(key, entry);
  return entry.id;
}

/** Cache `id` only if the repository still carries the stamp `id` came from, and only if
 * no clear happened since the derivation started (B2/B3). `nogit` is never a stamp an id
 * may be stored under: git found a repository our walk could not see, so nothing about
 * that id — HEAD moves, replacement, deletion — can be validated against it. */
function durableCacheSet(key: string, resolvedCwd: string, id: string, before: string | null, generation: number): void {
  const stamp = durableGitStamp(resolvedCwd);
  if (before === null || before === "nogit" || stamp !== before || generation !== durableCacheGeneration) return;
  durableWorkspaceCache.delete(key);
  durableWorkspaceCache.set(key, { id, stamp, expiresAt: Date.now() + DURABLE_WORKSPACE_CACHE_TTL_MS });
  while (durableWorkspaceCache.size > DURABLE_WORKSPACE_CACHE_MAX) durableWorkspaceCache.delete(durableWorkspaceCache.keys().next().value as string);
}

function rootCommitSha(raw: string): string | undefined { const parsed = parseRootCommits(raw); return parsed || undefined; }

function worktreeRelPath(resolvedCwd: string, gitDir: string, gitCommonDir: string): string {
  const resolveOne = (raw: string): string => { const value = raw.trim(); try { return realpathSync(value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) ? value : `${resolvedCwd}/${value}`); } catch { return value; } };
  return resolveOne(gitDir) === resolveOne(gitCommonDir) ? "" : basename(resolveOne(gitDir));
}

/**
 * Run git commands to derive the durable workspace id for `cwd`.
 *
 * Returns `undefined` if:
 * - git is unavailable (git not installed, PATH issue, Windows no-git)
 * - `cwd` is not inside a git repository
 * - any git command fails for any reason
 *
 * On success returns `computeDurableWorkspaceId(rootCommitSHA, worktreeRelPath)`.
 */
export function durableWorkspaceId(cwd: string): string | undefined {
  // Resolve the real path for the git -C argument, but don't propagate errors.
  let resolvedCwd: string;
  try {
    resolvedCwd = realpathSync(cwd);
  } catch {
    resolvedCwd = cwd;
  }

  // Git spawn options: inherit nothing from the calling process's I/O,
  // never hang on stdin, and use a generous but finite timeout (5 s).
  const spawnOpts = {
    cwd: resolvedCwd,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    timeout: DURABLE_GIT_TIMEOUT_MS,
    windowsHide: true
  };

  // --- rootCommitSHA -------------------------------------------------------
  let rootCommitSHA: string;
  try {
    const raw = execFileSync(
      "git",
      ["-C", resolvedCwd, ...ROOT_COMMITS_LOG_ARGS],
      spawnOpts
    ).toString("utf8");
    // Replace rewritten roots first, then dedupe/sort/join (see parseRootCommits),
    // so multiple roots stay deterministic regardless of the output order.
    rootCommitSHA = parseRootCommits(raw);
    if (!rootCommitSHA) return undefined;
  } catch {
    return undefined;
  }

  // --- worktreeRelPath -----------------------------------------------------
  let worktreeRelPath: string;
  try {
    // git-dir is the effective .git directory (or .git/worktrees/<name> for a
    // linked worktree).
    const gitDir = execFileSync(
      "git",
      ["-C", resolvedCwd, "rev-parse", "--git-dir"],
      spawnOpts
    )
      .toString("utf8")
      .trim();

    // git-common-dir is always the top-level .git directory (same as git-dir
    // for the main worktree).
    const gitCommonDir = execFileSync(
      "git",
      ["-C", resolvedCwd, "rev-parse", "--git-common-dir"],
      spawnOpts
    )
      .toString("utf8")
      .trim();

    // Resolve both to real (absolute) paths before comparing; git may return
    // relative paths such as ".git".
    let resolvedGitDir: string;
    let resolvedCommonDir: string;
    try {
      resolvedGitDir = realpathSync(
        gitDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(gitDir)
          ? gitDir
          : `${resolvedCwd}/${gitDir}`
      );
    } catch {
      resolvedGitDir = gitDir;
    }
    try {
      resolvedCommonDir = realpathSync(
        gitCommonDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(gitCommonDir)
          ? gitCommonDir
          : `${resolvedCwd}/${gitCommonDir}`
      );
    } catch {
      resolvedCommonDir = gitCommonDir;
    }

    if (resolvedGitDir === resolvedCommonDir) {
      // Main worktree — no relative path embedded.
      worktreeRelPath = "";
    } else {
      // Linked worktree: .git/worktrees/<name>
      // basename of resolvedGitDir is the worktree name, which is stable and
      // contains no absolute path.
      worktreeRelPath = basename(resolvedGitDir);
    }
  } catch {
    return undefined;
  }

  return computeDurableWorkspaceId(rootCommitSHA, worktreeRelPath);
}

/** One git command under `timeoutMs`; the deadline kills it AND drops the pipes a
 * wrapper can hold open forever, which is what execFile waits on (B3). */
function execGitAsync(resolvedCwd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("git", [...args], { cwd: resolvedCwd, encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolvePromise(stdout));
    setTimeout(() => { child.kill("SIGKILL"); child.stdout?.destroy(); child.stderr?.destroy(); }, timeoutMs).unref();
  });
}

/** No durable id to fail closed TO (unborn, no repo, git's own verdict): legacy (B4). */
function failClosed(stamp: string | null, resolvedCwd: string, error: unknown): undefined {
  const stderr = String((error as { stderr?: string } | null)?.stderr ?? "");
  if (stamp === null || stamp === "nogit" || stamp.endsWith("\nunborn") || /not a git repository/i.test(stderr)) return undefined;
  throw new DurableWorkspaceIdError(resolvedCwd, error);
}

/** `durableWorkspaceId` async: ONE deadline for the whole derivation, coalesced callers
 * keyed on the stamp they started from, and a bounded cache the stamp invalidates
 * (B1-B4). */
export async function durableWorkspaceIdAsync(cwd: string, options?: { timeoutMs?: number }): Promise<string | undefined> {
  let resolvedCwd: string;
  try { resolvedCwd = realpathSync(cwd); } catch { resolvedCwd = cwd; }
  const requested = options?.timeoutMs, timeoutMs = typeof requested === "number" && Number.isFinite(requested) && requested > 0 ? requested : DURABLE_GIT_TIMEOUT_MS;
  const stampBefore = durableGitStamp(resolvedCwd), generation = durableCacheGeneration, cacheKey = durableCacheKey(resolvedCwd);
  const cachedId = durableCacheGet(cacheKey, stampBefore); if (cachedId !== undefined) return cachedId;
  const inflightKey = `${cacheKey}\0${stampBefore ?? ""}\0${timeoutMs}`, inflight = durableWorkspaceInflight.get(inflightKey);
  if (inflight) return inflight;
  const deadline = Date.now() + timeoutMs, remaining = (): number => Math.max(1, deadline - Date.now());
  const task = (async (): Promise<string | undefined> => {
    try {
      const root = rootCommitSha(await execGitAsync(resolvedCwd, ["-C", resolvedCwd, ...ROOT_COMMITS_LOG_ARGS], remaining()));
      if (!root) return undefined;
      const dirs = (await execGitAsync(resolvedCwd, ["-C", resolvedCwd, "rev-parse", "--git-dir", "--git-common-dir"], remaining())).trim().split(/\r?\n/);
      const id = computeDurableWorkspaceId(root, worktreeRelPath(resolvedCwd, dirs[0] ?? "", dirs[1] ?? dirs[0] ?? ""));
      durableCacheSet(cacheKey, resolvedCwd, id, stampBefore, generation); return id;
    } catch (error) { return failClosed(stampBefore, resolvedCwd, error); }
  })();
  const settle = (): void => { if (durableWorkspaceInflight.get(inflightKey) === task) durableWorkspaceInflight.delete(inflightKey); };
  durableWorkspaceInflight.set(inflightKey, task); void task.then(settle, settle);
  return task;
}
