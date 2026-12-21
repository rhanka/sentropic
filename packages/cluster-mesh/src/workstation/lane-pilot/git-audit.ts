import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkstationPolicy } from './types.js';

const AI_TRAILER_RE = /(?:^|\n)\s*(?:(?:co-author(?:ed)?(?:[-\s]+by)?|claude-session|generated[-\s]+by|generated[-\s]+with)\s*:|generated\s+(?:with|by)\s+(?:\[|claude|mistral|vibe|codex|gemini|copilot|cursor|antigravity|ai\b)|co-author(?:ed)?\s+by\s+\S)|claude\.com\/claude-code|claude\.ai\/code\/session_|🤖/i;
const PYTHON_EXT_RE = /\.(?:py|pyw|pyi)$/i;
const PYTHON_SHEBANG_RE = /^#!\s*(?:\/\S*\/)?(?:env\s+(?:-\S+\s+)*)?python(?:\d+(?:\.\d+)*)?(?:\s|$)/i;
const SHA_RE = /^[0-9a-f]{40}$/;

export interface LanePrivateGitContext {
  readonly commonGitDir: string; readonly laneGitDir: string; readonly dotGitPointerFile: string;
  readonly branch: string; readonly baseSha: string;
  readonly configSha256: string; readonly alternatesSha256: string;
}

export type AuditResult =
  | { readonly ok: true; readonly auditedCommits: readonly string[]; readonly laneSha: string; readonly laneRef?: string }
  | { readonly ok: false; readonly code: 'lane-commit-audit-failed' | 'lane-git-ref-tampered'; readonly reason: string; readonly violations: readonly string[] };

const sha256File = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex');
const SAFE_GIT_ARGS = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'log.showSignature=false',
  '-c', 'gpg.program=/bin/false', '-c', 'diff.external=false',
  '-c', 'core.pager=cat', '-c', 'core.fsckObjects=true',
] as const;

function safeGit(gitDir: string, args: readonly string[], extraEnv: Readonly<Record<string, string>> = {}): string {
  return execFileSync('/usr/bin/git', ['--git-dir', gitDir, ...SAFE_GIT_ARGS, ...args], {
    env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0', PATH: '/usr/bin:/bin', ...extraEnv },
    encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readBlobPrefix(gitDir: string, spec: string, extraEnv: Readonly<Record<string, string>>): string {
  try {
    return execFileSync('/usr/bin/git', ['--git-dir', gitDir, ...SAFE_GIT_ARGS, 'cat-file', 'blob', spec], {
      env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0', PATH: '/usr/bin:/bin', ...extraEnv },
      encoding: 'utf8', timeout: 5_000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    }).slice(0, 256);
  } catch (err) {
    const partial = (err as { stdout?: Buffer | string }).stdout;
    return partial ? String(partial).slice(0, 256) : '';
  }
}

function hasSymlinkUnder(dir: string): boolean {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink()) return true;
  if (!st.isDirectory()) return false;
  return readdirSync(dir).some((name) => hasSymlinkUnder(join(dir, name)));
}

function readRawRefSha(laneGitDir: string, refName: string): string | undefined {
  try {
    const fd = openSync(join(laneGitDir, refName), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const sha = readFileSync(fd, 'utf8').trim(); return SHA_RE.test(sha) ? sha : undefined; }
    finally { closeSync(fd); }
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined; }
  try {
    const fd = openSync(join(laneGitDir, 'packed-refs'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      for (const line of readFileSync(fd, 'utf8').split('\n')) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refName && sha && SHA_RE.test(sha)) return sha;
      }
    } finally { closeSync(fd); }
  } catch { /* absent */ }
  return undefined;
}

/** B4: create a lane-private shared gitdir outside `<commonGitDir>`; host `<commonGitDir>` stays RO in cage. */
export function prepareLanePrivateGitDir(input: {
  readonly commonGitDir: string; readonly worktree: string; readonly runTmp: string;
  readonly branch: string; readonly baseSha: string;
}): LanePrivateGitContext {
  const common = realpathSync(input.commonGitDir), laneGitDir = join(input.runTmp, 'gitdir');
  mkdirSync(input.runTmp, { recursive: true, mode: 0o700 });
  execFileSync('/usr/bin/git', [...SAFE_GIT_ARGS, 'clone', '--shared', '--bare', '--no-tags', common, laneGitDir], {
    env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent', PATH: '/usr/bin:/bin' },
    timeout: 15_000, stdio: ['ignore', 'ignore', 'pipe'],
  });
  writeFileSync(join(laneGitDir, 'HEAD'), `ref: refs/heads/${input.branch}\n`, { mode: 0o600 });
  const refPath = join(laneGitDir, 'refs', 'heads', input.branch);
  mkdirSync(dirname(refPath), { recursive: true, mode: 0o700 });
  writeFileSync(refPath, `${input.baseSha}\n`, { mode: 0o600 });
  safeGit(laneGitDir, ['--work-tree', input.worktree, 'read-tree', input.baseSha]);
  const dotGitPointerFile = join(input.runTmp, 'dot-git-file');
  writeFileSync(dotGitPointerFile, `gitdir: ${laneGitDir}\n`, { mode: 0o400 });
  return {
    commonGitDir: common, laneGitDir, dotGitPointerFile, branch: input.branch, baseSha: input.baseSha,
    configSha256: sha256File(join(laneGitDir, 'config')),
    alternatesSha256: sha256File(join(laneGitDir, 'objects', 'info', 'alternates')),
  };
}

/**
 * B2 + B4: audit `baseSha..laneSha` strictly through trusted `<commonGitDir>` using
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES=<laneGitDir>/objects`. Never runs git through `<wt>/.git`
 * and never parses `<laneGitDir>/config`. Flags Python by extension AND shebang content.
 */
export function auditLaneCommitsOutOfCage(input: {
  readonly git: LanePrivateGitContext;
  readonly policy: Pick<WorkstationPolicy, 'ownerName' | 'ownerEmail'>;
  readonly runId: string;
}): AuditResult {
  const { git, policy, runId } = input;
  if (sha256File(join(git.laneGitDir, 'config')) !== git.configSha256) return { ok: false, code: 'lane-git-ref-tampered', reason: 'lane gitdir config mutated', violations: ['config-mutated'] };
  if (sha256File(join(git.laneGitDir, 'objects', 'info', 'alternates')) !== git.alternatesSha256) return { ok: false, code: 'lane-git-ref-tampered', reason: 'lane gitdir alternates mutated', violations: ['alternates-mutated'] };
  if (hasSymlinkUnder(join(git.laneGitDir, 'objects')) || hasSymlinkUnder(join(git.laneGitDir, 'refs'))) return { ok: false, code: 'lane-git-ref-tampered', reason: 'symlink detected inside lane gitdir', violations: ['gitdir-symlink'] };
  const laneSha = readRawRefSha(git.laneGitDir, `refs/heads/${git.branch}`);
  if (!laneSha) return { ok: false, code: 'lane-git-ref-tampered', reason: 'missing or invalid lane branch ref', violations: ['missing-lane-ref'] };
  if (laneSha === git.baseSha) return { ok: true, auditedCommits: [], laneSha };

  const altEnv = { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(git.laneGitDir, 'objects') };
  const violations: string[] = [];
  let commits: string[] = [];
  try {
    if (safeGit(git.commonGitDir, ['cat-file', '-t', laneSha], altEnv).trim() !== 'commit') {
      return { ok: false, code: 'lane-commit-audit-failed', reason: 'lane HEAD is not a commit object', violations: ['invalid-commit-type'] };
    }
    const listOut = safeGit(git.commonGitDir, ['rev-list', `${git.baseSha}..${laneSha}`], altEnv).trim();
    commits = listOut ? listOut.split('\n').filter((s) => SHA_RE.test(s)) : [];
    for (const sha of commits) {
      const [an, ae, cn, ce, ...rest] = safeGit(git.commonGitDir, ['show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce%x00%B', sha], altEnv).split('\0');
      if (policy.ownerName && (an !== policy.ownerName || cn !== policy.ownerName)) violations.push(`${sha.slice(0, 9)}:author-name`);
      if (policy.ownerEmail && (ae !== policy.ownerEmail || ce !== policy.ownerEmail)) violations.push(`${sha.slice(0, 9)}:author-email`);
      if (AI_TRAILER_RE.test(rest.join('\0'))) violations.push(`${sha.slice(0, 9)}:ai-trailer`);
    }
    const parts = safeGit(git.commonGitDir, ['diff', '--no-renames', '--name-status', '-z', `${git.baseSha}..${laneSha}`], altEnv).split('\0').filter(Boolean);
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i]!, filePath = parts[i + 1]!;
      if (status.startsWith('D')) continue;
      if (PYTHON_EXT_RE.test(filePath)) { violations.push(`python-ext:${filePath}`); continue; }
      if (PYTHON_SHEBANG_RE.test(readBlobPrefix(git.commonGitDir, `${laneSha}:${filePath}`, altEnv))) violations.push(`python-shebang:${filePath}`);
    }
  } catch (err) {
    return { ok: false, code: 'lane-commit-audit-failed', reason: err instanceof Error ? err.message : 'git audit error', violations: ['git-error'] };
  }
  if (violations.length > 0) return { ok: false, code: 'lane-commit-audit-failed', reason: `audit failed: ${violations.join(', ')}`, violations };
  const laneRef = `refs/lanes/${runId}`;
  safeGit(git.commonGitDir, ['update-ref', laneRef, laneSha], altEnv);
  return { ok: true, auditedCommits: commits, laneSha, laneRef };
}
