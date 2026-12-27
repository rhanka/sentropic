// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { WorkstationPolicy } from '../../lane-pilot/types.js';
import { Refusal, inside, type Folder } from './folder.js';

export interface GitPlaces {
  /** Settings, hooks and history, shared by the worktrees. */
  readonly common: string;
  /** Position, index and locks of this folder. Equal to `common` in a main checkout. */
  readonly own: string;
}

/**
 * Finds the git data of the folder without running git. The pointer of a linked worktree is a file of the repository,
 * so it can lie: it is believed only when the git data names this folder back, from its own `worktrees` folder.
 */
export function gitPlaces(folder: Folder): GitPlaces | null {
  const dotGit = join(folder.root, '.git'), stat = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isDirectory()) return existsSync(join(dotGit, 'commondir')) ? null : { common: dotGit, own: dotGit };
  if (!stat.isFile() || stat.size > 4096) return null;
  try {
    const line = /^gitdir: (.+)\n?$/.exec(readFileSync(dotGit, 'utf8'));
    if (!line) return null;
    const own = realpathSync(resolve(folder.root, line[1]!)), worktrees = dirname(own), common = dirname(worktrees);
    const back = readFileSync(join(own, 'gitdir'), 'utf8').trim(), shared = readFileSync(join(own, 'commondir'), 'utf8').trim();
    const linked = worktrees === join(common, 'worktrees') && realpathSync(back) === realpathSync(dotGit)
      && realpathSync(resolve(own, shared)) === common && existsSync(join(common, 'HEAD')) && inside(folder.root, common) === null;
    return linked ? { common, own } : null;
  } catch { return null; }
}

export const bind = (kind: '--bind' | '--ro-bind', from: string, to = from): string[] => [kind, from, to];

export interface Identity { readonly name?: string; readonly email?: string }

/** The only git settings of the owner that enter the closed space: no hook, no housekeeping, the name on a commit. */
export function gitSettings({ name, email }: Identity): string {
  const text = (value: string): string => `"${value.replace(/[\u0000-\u001f]/g, ' ').replace(/["\\]/g, '\\$&')}"`;
  return ['[core]', '\thooksPath = /dev/null', '[gc]', '\tauto = 0', '[protocol "file"]', '\tallow = never',
    ...(name || email ? ['[user]'] : []), ...(name ? [`\tname = ${text(name)}`] : []), ...(email ? [`\temail = ${text(email)}`] : []), ''].join('\n');
}

/**
 * The settings of the repository win over a global file, but not over these. Each of them would start a program. Not
 * covered: `diff.external` (git fails on an empty one), the filters and the `textconv` of a file type, whose names are
 * free. What they start stays in the closed space.
 */
const FORCED: readonly (readonly [string, string])[] = [['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['core.sshCommand', 'ssh'],
  ['commit.gpgSign', 'false'], ['tag.gpgSign', 'false'], ['log.showSignature', 'false'], ['gc.auto', '0'], ['protocol.file.allow', 'never'],
  ['core.editor', 'true'], ['sequence.editor', 'true'], ['core.askPass', 'true'], ['gpg.program', 'gpg']];
/** An empty helper forgets the ones of the repository. The closed space drops an empty variable, so it goes in the one of `git -c`. */
export const forcedSettings = (): Record<string, string> => Object.fromEntries([['GIT_CONFIG_PARAMETERS', "'credential.helper='"], ['GIT_CONFIG_COUNT', String(FORCED.length)],
  ...FORCED.flatMap(([name, value], i) => [[`GIT_CONFIG_KEY_${i}`, name], [`GIT_CONFIG_VALUE_${i}`, value]])]);

/** Name of the owner for a commit: the policy of the workstation, else the git settings of the home. */
export function identityOf(policy: WorkstationPolicy, env: Readonly<Record<string, string | undefined>>, home: string): Identity {
  const read = (key: string): string | undefined => {
    try { return execFileSync('/usr/bin/git', ['config', '--global', '--get', key], { cwd: '/', env: { PATH: env['PATH'], HOME: home, XDG_CONFIG_HOME: env['XDG_CONFIG_HOME'] }, encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return undefined; }
  };
  return { name: policy.ownerName ?? read('user.name'), email: policy.ownerEmail ?? read('user.email') };
}

/** Preserve on-disk repository formats without bringing repository commands into Git reads. */
export function readOnlyGitSettings(git: GitPlaces): string {
  const file = join(git.common, 'config');
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return gitSettings({});
  if (!info.isFile() || info.size > 65_536) throw new Refusal('The git config is not a readable regular file');
  const fields = '^(core\\.(repositoryformatversion|filemode|ignorecase|symlinks)|extensions\\.(objectformat|refstorage))$';
  const answer = spawnSync('/usr/bin/git', ['config', '--file', file, '--no-includes', '--null', '--get-regexp', fields],
    { env: {}, cwd: '/', timeout: 2_000, maxBuffer: 65_536, encoding: 'utf8' });
  if (answer.error || (answer.status !== 0 && answer.status !== 1)) throw new Refusal('The git config could not be read');
  const safe = [gitSettings({})];
  for (const pair of answer.stdout.split('\0').filter(Boolean)) {
    const match = /^(core|extensions)\.([a-z]+)\n([a-zA-Z0-9-]+)$/.exec(pair);
    if (!match) throw new Refusal('The git config contains an invalid repository format or setting');
    const [, section, name, value] = match;
    safe.push(`[${section}]\n\t${name} = ${value}\n`);
  }
  return safe.join('');
}

const settingsFolders = (git: GitPlaces): string[] => ['hooks', 'info', 'modules', 'worktrees', 'objects/info'].map((name) => join(git.common, name));
const settingsFiles = (git: GitPlaces): string[] => [...new Set([git.common, git.own])].map((place) => join(place, 'config.worktree'));

/** The files of a settings folder. The objects of a submodule are history, not settings. */
function filesIn(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (!entry.isDirectory()) return [path];
    return basename(folder) === 'objects' && entry.name !== 'info' ? [] : filesIn(path);
  });
}

/**
 * A read-only mount covers one name of a file. With a hard link made before, the same settings could be written under
 * their second name. The kernel refuses a new link across two mounts, so only the start is checked.
 */
export function refuseSecondNames(git: GitPlaces): void {
  const names = [join(git.common, 'config'), ...settingsFiles(git), ...settingsFolders(git).flatMap(filesIn)];
  const twice = names.find((path) => { const stat = lstatSync(path, { throwIfNoEntry: false }); return stat?.isFile() && stat.nlink > 1; });
  if (twice) throw new Refusal(`${twice} has a second name (a hard link), which a command could write to: commands are refused until one of the two is removed`);
}

/** Settings and hooks start programs, so they stay read-only even when the history is writable. */
export function gitMounts(root: string, git: GitPlaces, write: boolean, empty: string, emptyFolder: string): string[] {
  const { common, own } = git, linked = own !== common;
  if (!write) return [...bind('--ro-bind', common), ...(linked ? bind('--ro-bind', join(root, '.git')) : [])];
  const args = [...bind('--bind', common), ...bind('--ro-bind', join(common, 'config'))];
  for (const path of settingsFolders(git)) {
    args.push(...bind('--ro-bind', existsSync(path) ? path : emptyFolder, path));
  }
  if (linked) {
    args.push(...bind('--bind', own), ...bind('--ro-bind', join(root, '.git')));
    for (const name of ['commondir', 'gitdir']) args.push(...bind('--ro-bind', join(own, name)));
  }
  for (const path of settingsFiles(git)) {
    args.push(...bind('--ro-bind', existsSync(path) ? path : empty, path));
  }
  return args;
}

/**
 * A `commondir` file in the git data moves its settings elsewhere, and it cannot be covered without breaking git for
 * the other programs. So it is looked for after the command and removed. bwrap also leaves an empty place where a
 * setting did not exist: it is removed too.
 */
export function guardGit(git: GitPlaces): () => string[] {
  const pointer = join(git.common, 'commondir'), absent = [...settingsFolders(git), ...settingsFiles(git)].filter((path) => !existsSync(path));
  // A link can be replaced by the command, together with what it covers.
  if ([join(git.common, 'config'), ...settingsFolders(git), ...settingsFiles(git)].some((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new Refusal('the git settings of this folder are links: its history is not opened for writing');
  }
  return () => {
    for (const path of absent) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      try { if (stat?.isDirectory()) rmdirSync(path); else if (stat?.size === 0) rmSync(path); } catch { /* not empty: git made it meanwhile */ }
    }
    if (!lstatSync(pointer, { throwIfNoEntry: false })) return [];
    rmSync(pointer, { recursive: true, force: true });
    return ['The command tried to move the git settings (commondir): removed.'];
  };
}
