import { isAbsolute, resolve } from "node:path";
import { runScrubbedGitSync, safeRealpath, type LocalRepoBinding } from "../onboarding-core.js";

function displayPath(path?: string): string {
  if (typeof path !== "string" || !path) return "<unavailable>";
  // Seven path fields at most, leaving room for the labels within 2048 characters.
  const line = path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
  return line.length <= 240 ? line : `${line.slice(0, 119)}…${line.slice(-120)}`;
}

/** Best effort, only after refusal. Never feed these probes back into the binding. */
export function mainRootMessage(
  reason: string, env: Readonly<Record<string, string | undefined>>,
  presencePath?: string, binding?: LocalRepoBinding, claimPath?: string,
): string {
  const target = binding?.targetReal ?? (presencePath ? safeRealpath(presencePath) : undefined);
  const git = (...args: string[]) => {
    if (!target) return undefined;
    try {
      const result = runScrubbedGitSync(target, args, env);
      if (!result.error && !result.signal && result.status === 0) return result.stdout;
    } catch { /* A failed diagnostic must preserve the original refusal. */ }
    return undefined;
  };

  let cwd: string | undefined;
  try { cwd = process.cwd(); } catch { /* The working directory may have been removed. */ }
  const top = git("rev-parse", "--show-toplevel")?.replace(/\r?\n$/, "");
  let linked = binding?.isLinkedWorktree;
  if (!binding) {
    // A deleted core.worktree can prevent even 'git config' from starting.
    // Override it for metadata only, never for --show-toplevel.
    const dirs = git("--work-tree=.", "rev-parse", "--path-format=absolute", "--git-common-dir", "--absolute-git-dir")
      ?.trimEnd().split(/\r?\n/);
    if (dirs?.length === 2 && dirs.every(isAbsolute)) linked = dirs[0] !== dirs[1];
  }
  const details = [
    `repoMainRoot=${displayPath(binding?.repoMainRoot)}`,
    `presencePath=${displayPath(presencePath)}`,
    ...(claimPath === undefined ? [] : [`claimPath=${displayPath(claimPath)}`]),
    `cwd=${displayPath(cwd)}`,
    `isLinkedWorktree=${linked ?? "<unknown>"}`,
    `toplevel=${displayPath(top && isAbsolute(top) ? top : undefined)}`,
  ];
  // NUL delimiters preserve spaces, tabs and newlines in both the origin and value.
  const config = git("--work-tree=.", "config", "--null", "--show-origin", "--get", "core.worktree");
  const [origin, value] = config?.split("\0") ?? [];
  if (target && origin?.startsWith("file:") && value !== undefined) {
    details.push(`core.worktree=${displayPath(value)}`, `source=${displayPath(resolve(target, origin.slice(5)))}`);
  }
  return `${reason} (${details.join(", ")})`;
}
