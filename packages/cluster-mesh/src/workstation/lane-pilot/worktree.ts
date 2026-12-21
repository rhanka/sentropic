import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export interface VerifiedWorktree {
  readonly worktree: string;
  readonly repoRoot: string;
  readonly commonGitDir: string;
  readonly linkedGitDir: string;
  readonly branch: string;
  readonly baseSha: string;
}

export type WorktreeCheckResult =
  | { readonly ok: true; readonly info: VerifiedWorktree }
  | { readonly ok: false; readonly code: 'lane-worktree-invalid'; readonly reason: string };

const refuse = (reason: string): WorktreeCheckResult => ({ ok: false, code: 'lane-worktree-invalid', reason });

function scrubbedGitEnv(env: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL']) {
    if (env[key]) out[key] = env[key];
  }
  return out;
}

function runGit(cwd: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>): string {
  return execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'log.showSignature=false', ...args], {
    env: scrubbedGitEnv(env),
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** Verify `worktree` is a dedicated linked git worktree under `authorizedRepoRoot` (outside $HOME and /tmp). */
export function verifyDedicatedWorktree(
  worktree: string,
  authorizedRepoRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): WorktreeCheckResult {
  if (!isAbsolute(worktree) || !isAbsolute(authorizedRepoRoot)) return refuse('paths must be absolute');
  try {
    const lane = realpathSync(worktree);
    const authRoot = realpathSync(authorizedRepoRoot);
    const home = realpathSync(env['HOME'] || homedir());
    if (lane === home || /^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/.test(lane)) {
      return refuse('worktree cannot be $HOME or under system temp directories');
    }
    const dotGit = lstatSync(join(lane, '.git'));
    if (!dotGit.isFile()) return refuse('worktree must be a linked git worktree (.git must be a file)');
    const listing = runGit(lane, ['worktree', 'list', '--porcelain', '-z'], env);
    const roots = listing.split('\0\0').filter(Boolean).map((rec) => realpathSync(rec.split('\0')[0]!.slice('worktree '.length)));
    const main = roots[0];
    if (!main || main !== authRoot) return refuse('worktree repo root does not match authorizedRepoRoot');
    if (main === lane || !roots.slice(1).includes(lane)) return refuse('main checkout is forbidden; use a linked worktree');
    const relToMain = relative(main, lane);
    if (relToMain === '' || (!relToMain.startsWith('..') && !isAbsolute(relToMain))) {
      return refuse('linked worktree must be outside the main checkout directory tree');
    }
    const rev = runGit(lane, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir'], env)
      .trim().split('\n').map((s) => realpathSync(s));
    const [commonGitDir, linkedGitDir] = rev;
    if (!commonGitDir || !linkedGitDir || commonGitDir === linkedGitDir) return refuse('invalid linked git dirs');
    const branch = runGit(lane, ['symbolic-ref', '--short', 'HEAD'], env).trim();
    const baseSha = runGit(lane, ['rev-parse', 'HEAD'], env).trim();
    if (!/^[0-9a-f]{40}$/.test(baseSha)) return refuse('invalid HEAD commit sha');
    return { ok: true, info: { worktree: lane, repoRoot: main, commonGitDir, linkedGitDir, branch, baseSha } };
  } catch (err) {
    return refuse(`worktree verification failed: ${err instanceof Error ? err.message : 'error'}`);
  }
}

export interface WorktreeLockRef {
  readonly lockDir: string;
  readonly lockFile: string;
  readonly token: string;
}

export interface WorktreeLockHandle extends WorktreeLockRef {
  stampSupervisor(supervisorPid: number): void;
  release(): void;
}

export type WorktreeLockResult =
  | { readonly ok: true; readonly handle: WorktreeLockHandle }
  | { readonly ok: false; readonly code: 'lane-worktree-occupied'; readonly reason: string };

const isPidAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** N3: lock lives strictly outside the lane-writable worktree under `<stateDir>/locks/<sha256>.lock`. */
export function resolveExternalLockPath(stateDir: string, canonicalWorktree: string): string {
  const key = createHash('sha256').update(resolve(canonicalWorktree)).digest('hex');
  return join(stateDir, 'locks', `${key}.lock`);
}

/** Rehydrate a serialized lock reference inside the detached `_supervise` process (N3). */
export function rehydrateExternalWorktreeLock(ref: WorktreeLockRef): WorktreeLockHandle {
  const writeClaim = (data: Record<string, unknown>) => {
    const tmp = `${ref.lockFile}.${ref.token}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, ref.lockFile);
  };
  return {
    lockDir: ref.lockDir,
    lockFile: ref.lockFile,
    token: ref.token,
    stampSupervisor(supervisorPid) {
      try {
        const cur = JSON.parse(readFileSync(ref.lockFile, 'utf8')) as Record<string, unknown>;
        if (cur['token'] === ref.token) writeClaim({ ...cur, supervisorPid });
      } catch { /* keep holderPid fallback */ }
    },
    release() {
      try {
        const cur = JSON.parse(readFileSync(ref.lockFile, 'utf8')) as { token?: string };
        if (cur.token === ref.token) rmSync(ref.lockDir, { recursive: true, force: true });
      } catch { /* already gone */ }
    },
  };
}

export function acquireExternalWorktreeLock(
  stateDir: string,
  canonicalWorktree: string,
  holderPid: number = process.pid,
  checkAlive: (pid: number) => boolean = isPidAlive,
): WorktreeLockResult {
  const locksRoot = join(stateDir, 'locks');
  const lockDir = resolveExternalLockPath(stateDir, canonicalWorktree);
  const lockFile = join(lockDir, 'claim.json');
  const token = randomBytes(16).toString('hex');
  mkdirSync(locksRoot, { recursive: true, mode: 0o700 });
  const tryCreate = (): boolean => {
    try { mkdirSync(lockDir, { mode: 0o700 }); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      return false;
    }
  };
  if (!tryCreate()) {
    try {
      const claim = JSON.parse(readFileSync(lockFile, 'utf8')) as { holderPid?: number; supervisorPid?: number };
      const pid = Number.isSafeInteger(claim.supervisorPid) && (claim.supervisorPid ?? 0) > 1 ? claim.supervisorPid! : claim.holderPid ?? 0;
      if (checkAlive(pid)) return { ok: false, code: 'lane-worktree-occupied', reason: `worktree locked by live pid ${pid}` };
    } catch { /* unreadable stale claim is reaped only if missing claim file */ }
    rmSync(lockDir, { recursive: true, force: true });
    if (!tryCreate()) return { ok: false, code: 'lane-worktree-occupied', reason: 'concurrent lock contention' };
  }
  const handle = rehydrateExternalWorktreeLock({ lockDir, lockFile, token });
  const tmp = `${lockFile}.${token}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ token, worktree: resolve(canonicalWorktree), holderPid, claimedAtMs: Date.now() })}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, lockFile);
  return { ok: true, handle };
}
