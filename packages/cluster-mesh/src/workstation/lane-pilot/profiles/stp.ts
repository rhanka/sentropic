// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LanePrivateGitContext } from '../git-audit.js';
import type { SupervisorRunPlan } from '../supervisor.js';
import type { LockedProcessProfile } from '../types.js';

export function createStpProcessProfile(covered: string[] = []): LockedProcessProfile {
  return {
    profile: 'stp', defaultIdleTimeoutMs: 300_000,
    compileInvocation: ctx => ({
      binary: '/bin/node', fixedSafetyArgs: ['/app/dist/workstation/agent-terminal/worker.js'],
      stdinPayload: JSON.stringify({ prompt: ctx.promptText, covered }) + '\n',
      envAdditions: {}, copyInStateHomeRel: [], ephemeralCacheHomeRel: [], roHomeFiles: [], tmpfsHomeRel: [],
    }),
    // Only the supervisor reads the gateway response. Never parse worker output as model evidence.
    inspectPipeChunk: () => ({}),
  };
}

// Start with an empty root. Bind the packaged runtime independently of the untrusted checkout.
// No home, writable gitdir, inherited variables, loopback, user sockets or shell.
export async function stpCage(plan: SupervisorRunPlan, git: LanePrivateGitContext, signal: AbortSignal) {
  const { inside } = await import('../../agent-terminal/hands/folder.js');
  const { findHidden } = await import('../../agent-terminal/hands/walk.js');
  const { worktree: root } = plan.worktree;
  const dist = fileURLToPath(new URL('../../../', import.meta.url));
  const live = dirname(findPackageJSON('@sentropic/engram-live', import.meta.url)!);
  const ro = (src: string, dst = src) => ['--ro-bind', src, dst];
  if ([dist, live, process.execPath, plan.stateDir, homedir()].some(path => inside(root, realpathSync(path)) !== null))
    throw new Error('Owner home, worker runtime and state must be outside the worktree');
  const hidden = await findHidden({ root }, signal, new Set());
  const empty = join(plan.runTmp, 'empty'), blank = join(plan.runTmp, 'blank');
  mkdirSync(empty);
  writeFileSync(blank, '');
  const folders = new Set([...hidden.folders, ...hidden.modules, ...hidden.unchecked]);
  const files = new Set([...hidden.files, ...hidden.linked]);
  const history = new Set<string>();
  for (const mask of [...plan.policy.dlpMasks, '.h2a', '.claude', '.codex', '.gemini', '.vibe']) {
    const path = resolve(root, mask);
    // A deletion or an older revision can expose a masked path that no longer exists.
    const written = inside(root, path);
    if (written) history.add(written);
    if (!isAbsolute(mask) && !existsSync(path)) continue;
    const rel = inside(root, realpathSync(path));
    if (rel === '' || (!isAbsolute(mask) && rel === null)) throw new Error('Unsafe workstation mask');
    if (rel) (statSync(path).isDirectory() ? folders : files).add(rel);
  }
  const covered = [...folders, ...files].filter(path => {
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) if (folders.has(parent)) return false;
    return true;
  });
  if (covered.length > 2500) throw new Error('Too many paths to mask');
  const args = ['--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--unshare-uts',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv', '--proc', '/proc', '--dev', '/dev',
    ...['/lib', '/lib64', '/usr/lib'].filter(path => existsSync(path)).flatMap(path => ro(path)),
    ...ro(process.execPath, '/bin/node'), ...ro('/usr/bin/git'), ...ro(dist, '/app/dist'),
    ...ro(join(dist, '../package.json'), '/app/package.json'), ...ro(live, '/app/node_modules/@sentropic/engram-live'),
    ...ro(git.laneGitDir, '/git'), ...ro(blank, '/git/objects/info/alternates'), ...ro(join(git.commonGitDir, 'objects'), '/objects'),
    ...ro(root, '/work'), ...ro(blank, '/work/.git'), ...covered.flatMap(path => ro(folders.has(path) ? empty : blank, join('/work', path))),
    '--remount-ro', '/', '--chdir', '/work', '--'];
  return { args, covered: [...new Set([...covered, ...history])] };
}
