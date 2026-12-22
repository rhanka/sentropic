import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Typed code carried by every MCP startup-workspace containment refusal. */
export const WORKSPACE_OUTSIDE_STARTUP_CODE = "workspace-outside-startup";

const MAX_DEPTH = 64;
const MAX_LINK_BYTES = 4096;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function escapePath(value: string): string {
  return value.replace(CONTROL_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function shellQuote(value: string): string {
  return `'${escapePath(value).replace(/'/g, "'\\''")}'`;
}

function readLinkFile(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_LINK_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Single-line file content (one trailing newline), or undefined when malformed. */
function linkLine(content: string): string | undefined {
  const line = content.replace(/\r?\n$/, "");
  if (!line || /[\r\n]/.test(line) || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(line)) return undefined;
  return line;
}

/**
 * Bounded filesystem-only git-dir probe: walk up (bounded depth) to the first
 * `.git` entry. A directory is its own common dir; a file must hold one
 * `gitdir: <path>` line and that git dir's `commondir` file (relative to the
 * git dir, or absolute) gives the common dir. At most one gitdir indirection
 * is followed. Any read error, malformed content, permission error or depth
 * exhaustion returns undefined. Both dirs are realpath'd before comparison.
 */
function gitDirs(start: string): { gitDir: string; commonDir: string } | undefined {
  let cur = resolve(start);
  for (let depth = 0; depth <= MAX_DEPTH; depth++) {
    const entry = join(cur, ".git");
    let isDir: boolean;
    let isFile: boolean;
    try {
      const st = statSync(entry);
      isDir = st.isDirectory();
      isFile = !isDir && st.isFile();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      const parent = dirname(cur);
      if (parent === cur) return undefined;
      cur = parent;
      continue;
    }
    let gitDir: string;
    let commonDir: string;
    if (isDir) {
      gitDir = entry;
      commonDir = entry;
    } else if (isFile) {
      const content = readLinkFile(entry);
      const line = content === undefined ? undefined : linkLine(content);
      const match = line === undefined ? undefined : /^gitdir:[ \t]+(.+?)[ \t]*$/.exec(line);
      if (!match) return undefined;
      gitDir = isAbsolute(match[1]!) ? match[1]! : resolve(cur, match[1]!);
      const commonContent = readLinkFile(join(gitDir, "commondir"));
      const commonLine = commonContent === undefined ? undefined : linkLine(commonContent);
      if (commonLine === undefined) return undefined;
      commonDir = isAbsolute(commonLine) ? commonLine : resolve(gitDir, commonLine);
    } else {
      return undefined;
    }
    try {
      return { gitDir: realpathSync(gitDir), commonDir: realpathSync(commonDir) };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Message-only same-repository probe: "linked" when the target is a linked
 * worktree sharing the startup workspace's git common dir, "same" when both
 * resolve to the same common dir without a linked target git dir. A failed
 * probe claims nothing. This never widens scope: callers refuse before — and
 * regardless of — this answer.
 */
export function sameRepositoryRelation(target: string, startup: string): "linked" | "same" | undefined {
  const t = gitDirs(target);
  if (!t) return undefined;
  const s = gitDirs(startup);
  if (!s || s.commonDir !== t.commonDir) return undefined;
  return t.gitDir === t.commonDir ? "same" : "linked";
}

export function workspaceOutsideStartupMessage(prefix: string, target: string, startup: string): string {
  const home = `${startup}/tmp/worktrees/<slug>`;
  const shownTarget = escapePath(target);
  const shownStartup = escapePath(startup);
  const base = `${prefix} must stay within the MCP startup workspace (code: ${WORKSPACE_OUTSIDE_STARTUP_CODE}): ` +
    `target ${shownTarget} is outside startup workspace ${shownStartup}. ` +
    `Remediation: create the worktree under ${escapePath(home)} (git worktree add ${shellQuote(home)} <branch>).`;
  const relation = sameRepositoryRelation(target, startup);
  if (!relation) return base;
  const what = relation === "linked"
    ? `target ${shownTarget} is a linked worktree of the same repository as startup workspace ${shownStartup} (same git common dir)`
    : `target ${shownTarget} belongs to the same repository as startup workspace ${shownStartup} (same git common dir)`;
  return `${base} Note: ${what} — the location is refused, not the repository.`;
}
