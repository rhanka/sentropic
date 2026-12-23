import { createHash } from 'node:crypto';

export function normalizeRootCommits(shas: ReadonlyArray<string>): string {
  return [...new Set(shas.map((s) => s.trim()).filter((s) => s.length > 0))]
    .sort()
    .join(',');
}

/**
 * Durable, git-shared workspace id — byte-identical to track + h2a 0.68's
 * `durableWorkspaceId`:
 *
 *   workspaceId = "ws:" + sha256hex( rootCommitSHA + "\n" + worktreeRelPath )
 */
export function computeDurableWorkspaceId(
  rootCommitSHA: string,
  worktreeRelPath: string,
): string {
  const hex = createHash('sha256')
    .update(`${rootCommitSHA}\n${worktreeRelPath}`, 'utf8')
    .digest('hex');
  return `ws:${hex}`;
}
