import { createHash } from 'node:crypto';

export function normalizeRootCommits(shas: ReadonlyArray<string>): string {
  return [...new Set(shas.map((s) => s.trim()).filter((s) => s.length > 0))]
    .sort()
    .join(',');
}

/**
 * The one git output every durable-identity computation reads. `--max-parents=0`
 * lists the root commits (plus the boundary commit of a shallow clone); the
 * trailer field carries the `Rewritten-From:` values a history rewrite left on
 * them, comma-joined by git itself. `--no-show-signature` keeps signature
 * blocks (e.g. under `log.showSignature=true`) out of the parsed lines.
 */
export const ROOT_COMMITS_LOG_FORMAT =
  '%H %(trailers:key=Rewritten-From,valueonly,separator=%x2C)';

/** Arguments (after `git`) of the pinned rule command; prepend `-C <cwd>` at call sites that use it. */
export const ROOT_COMMITS_LOG_ARGS: readonly string[] = [
  'log',
  '--no-show-signature',
  '--no-color',
  '--max-parents=0',
  `--format=${ROOT_COMMITS_LOG_FORMAT}`,
  'HEAD',
];

const REWRITTEN_FROM_RE = /^[0-9a-f]{40}$/;

/**
 * Pure parser of {@link ROOT_COMMITS_LOG_ARGS} output: one line per root commit,
 * `<own id>` optionally followed by the comma-joined `Rewritten-From:` values.
 * Exactly one value of 40 lowercase hex digits replaces the own id; anything
 * else (none, several, wrong form) keeps the own id. Replacement happens
 * first, then duplicates are removed, sorted and joined with "," — so output
 * without any trailer is byte-identical to {@link normalizeRootCommits} on the
 * own ids. Returns "" when the output carries no commit line.
 */
export function parseRootCommits(raw: string): string {
  const effective: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const space = trimmed.indexOf(' ');
    const own = space === -1 ? trimmed : trimmed.slice(0, space);
    const values =
      space === -1
        ? []
        : trimmed
            .slice(space + 1)
            .trim()
            .split(',')
            .map((value) => value.trim())
            .filter((value) => value.length > 0);
    effective.push(values.length === 1 && REWRITTEN_FROM_RE.test(values[0]!) ? values[0]! : own);
  }
  return normalizeRootCommits(effective);
}

/**
 * Durable, git-shared workspace id — byte-identical to track + h2a 0.68's
 * `durableWorkspaceId`:
 *
 *   workspaceId = "ws:" + sha256hex( rootCommitSHA + "\n" + worktreeRelPath )
 *
 * where `rootCommitSHA` is the joined output of {@link parseRootCommits} (the
 * `Rewritten-From:` old id stands in for a rewritten root's own id).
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
