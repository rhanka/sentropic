import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { compileCageSocketArgs, type CageSocketFacts } from './cage-sockets.js';
import type { CompiledInvocation, HeadlessHarnessPatch, HeadlessLaneRole, WorkstationPolicy } from './types.js';

export interface LaneCageGitMounts {
  readonly commonGitDir: string;
  readonly laneGitDir: string;
  readonly dotGitPointerFile: string;
}

export interface CageMountInput {
  readonly policy: WorkstationPolicy; readonly role: HeadlessLaneRole;
  readonly worktree: string; readonly authorizedRepoRoot: string;
  readonly home: string; readonly runTmp: string;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly invocation: CompiledInvocation; readonly harness: HeadlessHarnessPatch;
  readonly git: LaneCageGitMounts; readonly allowDocker?: boolean;
  readonly dockerSocketPath?: string; readonly facts?: CageSocketFacts;
}

export type CageMountResult =
  | {
      readonly ok: true; readonly bwrapArgs: readonly string[]; readonly env: Record<string, string>;
      readonly allowDocker: boolean; readonly dockerApproval?: string;
      readonly networkMode: 'shared-loopback-deferred-m1'; readonly allowlistHomeRel: readonly string[];
    }
  | { readonly ok: false; readonly code: 'lane-cage-unavailable' | 'lane-docker-not-approved'; readonly reason: string };

const isSafeRel = (rel: string): boolean =>
  rel.length > 0 && !isAbsolute(rel) && !rel.split('/').some((seg) => seg === '..' || seg === '.' || seg === '');
const isUnder = (parent: string, child: string): boolean => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

const SKIP_STATE_DIRS = new Set([
  'log', 'logs', 'brain', 'conversations', 'presence', 'annotations', 'implicit', 'cache', 'caches',
  'crashes', 'daemon', 'media_cas', 'persistent_terminals', 'plugin_data', 'scratch', 'updater',
  'knowledge', 'mcp', 'bin', 'builtin',
]);
const SKIP_STATE_FILE_RE = /(?:\.(?:sock|lock|tmp|db|db-wal|db-shm|pb)|\.bak.*|^history\.jsonl|^last_check\.timestamp)$/i;
const MAX_COPY_FILE_BYTES = 1_048_576;
const MAX_COPY_TOTAL_BYTES = 8_388_608;
const MAX_COPY_DEPTH = 3;

function copyDirSafe(src: string, dst: string, depth = 0, budget = { left: MAX_COPY_TOTAL_BYTES }): void {
  if (depth > MAX_COPY_DEPTH || budget.left <= 0) return;
  const st = lstatSync(src, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
  mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(src)) {
    if (SKIP_STATE_DIRS.has(name) || SKIP_STATE_FILE_RE.test(name) || budget.left <= 0) continue;
    const from = join(src, name), to = join(dst, name), entry = lstatSync(from, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) copyDirSafe(from, to, depth + 1, budget);
    else if (entry.isFile() && entry.size <= MAX_COPY_FILE_BYTES && entry.size <= budget.left) {
      copyFileSync(from, to);
      budget.left -= entry.size;
    }
  }
}

/** N1: prepare per-lane copied CLI state and fresh empty caches inside `runTmp` (discarded on exit). */
export function preparePerLaneHomeDirs(
  home: string, runTmp: string, copyInStateRel: readonly string[], cacheRel: readonly string[],
): { readonly stateBinds: Array<{ src: string; dst: string }>; readonly cacheBinds: Array<{ src: string; dst: string }> } {
  const stateBinds: Array<{ src: string; dst: string }> = [];
  const cacheBinds: Array<{ src: string; dst: string }> = [];
  for (const rel of copyInStateRel) {
    if (!isSafeRel(rel)) continue;
    const src = join(home, rel), dst = join(runTmp, 'state', rel);
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    if (existsSync(src)) copyDirSafe(src, dst);
    stateBinds.push({ src: dst, dst: join(home, rel) });
  }
  for (const rel of cacheRel) {
    if (!isSafeRel(rel)) continue;
    const dst = join(runTmp, 'caches', rel);
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    cacheBinds.push({ src: dst, dst: join(home, rel) });
  }
  return { stateBinds, cacheBinds };
}

/** Write sanitized minimal gitconfig (no host credentials, no auto-gc, no hooks). */
export function writeSanitizedGitConfig(runTmp: string, policy: WorkstationPolicy): string {
  const path = join(runTmp, 'gitconfig');
  const lines = ['[core]', '\thooksPath = /dev/null', '[gc]', '\tauto = 0', '[protocol]', '\tfile.allow = never'];
  if (policy.ownerName || policy.ownerEmail) {
    lines.push('[user]');
    if (policy.ownerName) lines.push(`\tname = ${policy.ownerName}`);
    if (policy.ownerEmail) lines.push(`\temail = ${policy.ownerEmail}`);
  }
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o400 });
  return path;
}

/** Compile full B1/B3/B4/M2/N1 bubblewrap argument vector. */
export function compileCageMountArgs(input: CageMountInput): CageMountResult {
  const { policy, role, worktree, authorizedRepoRoot, home, runTmp, invocation, harness, git } = input;
  const exists = input.facts?.exists ?? existsSync;
  const sock = compileCageSocketArgs({
    policy, authorizedRepoRoot, hostEnv: input.hostEnv,
    ...(input.allowDocker !== undefined ? { allowDocker: input.allowDocker } : {}),
    ...(input.dockerSocketPath ? { dockerSocketPath: input.dockerSocketPath } : {}),
    envAdditions: { ...invocation.envAdditions, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
    ...(input.facts ? { facts: input.facts } : {}),
  });
  if (!sock.ok) return sock;

  const tmpDir = join(runTmp, 'tmp');
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  // B3: empty tmpfs $HOME hides ~/.kube, ~/.docker, ~/.aws, ~/.config/{gcloud,scw,gh}, ~/.claude, ~/.codex, ~/.npmrc, ~/.ssh, ~/.gnupg.
  const args: string[] = ['--ro-bind', '/', '/', '--bind', tmpDir, '/tmp', ...sock.bwrapArgs, '--tmpfs', home];
  const allowlistHomeRel: string[] = [];

  for (const rel of policy.homeAllowlist) {
    if (!isSafeRel(rel)) continue;
    const hostPath = join(home, rel);
    if (exists(hostPath)) { args.push('--ro-bind', hostPath, hostPath); allowlistHomeRel.push(rel); }
  }
  if (isAbsolute(invocation.binary) && isUnder(home, invocation.binary) && exists(invocation.binary)) {
    args.push('--ro-bind', invocation.binary, invocation.binary);
    allowlistHomeRel.push(relative(home, invocation.binary));
  }
  for (const skill of harness.extraRoSkillDirs ?? []) {
    if (!isSafeRel(skill.cageHomeRelDst) || !exists(skill.hostPath)) continue;
    args.push('--ro-bind', realpathSync(skill.hostPath), join(home, skill.cageHomeRelDst));
    allowlistHomeRel.push(skill.cageHomeRelDst);
  }
  args.push('--ro-bind', writeSanitizedGitConfig(runTmp, policy), join(home, '.gitconfig'));
  allowlistHomeRel.push('.gitconfig');

  const perLane = preparePerLaneHomeDirs(home, runTmp, invocation.copyInStateHomeRel, invocation.ephemeralCacheHomeRel);
  for (const bind of [...perLane.stateBinds, ...perLane.cacheBinds]) {
    args.push('--bind', bind.src, bind.dst);
    allowlistHomeRel.push(relative(home, bind.dst));
  }
  for (let i = 0; i < invocation.roHomeFiles.length; i += 1) {
    const f = invocation.roHomeFiles[i]!;
    if (!isSafeRel(f.homeRelDst)) continue;
    const staged = join(runTmp, `ro-home-${i}`);
    mkdirSync(dirname(staged), { recursive: true, mode: 0o700 });
    writeFileSync(staged, f.content, { mode: f.mode });
    args.push('--ro-bind', staged, join(home, f.homeRelDst));
    allowlistHomeRel.push(f.homeRelDst);
  }
  // B4: commonGitDir strictly RO; lane-private gitdir RW with RO config/hooks/info/objects/info.
  args.push('--ro-bind', git.commonGitDir, git.commonGitDir, role === 'build' ? '--bind' : '--ro-bind', worktree, worktree);
  args.push('--ro-bind', git.dotGitPointerFile, join(worktree, '.git'), '--bind', git.laneGitDir, git.laneGitDir);
  for (const sub of ['config', 'hooks', 'info', 'objects/info']) {
    const target = join(git.laneGitDir, sub);
    if (exists(target)) args.push('--ro-bind', target, target);
  }
  for (const mask of policy.dlpMasks) {
    const target = isAbsolute(mask) ? mask : join(worktree, mask);
    if (isAbsolute(mask) && !exists(target)) return { ok: false, code: 'lane-cage-unavailable', reason: `DLP mask target missing: ${target}` };
    if (exists(target)) args.push('--ro-bind', '/dev/null', target);
  }
  args.push('--chdir', worktree, '--', invocation.binary, ...invocation.fixedSafetyArgs);
  return { ok: true, bwrapArgs: args, env: sock.env, allowDocker: sock.allowDocker, ...(sock.dockerApproval ? { dockerApproval: sock.dockerApproval } : {}), networkMode: sock.networkMode, allowlistHomeRel };
}
