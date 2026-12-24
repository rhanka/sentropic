import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileCageSocketArgs } from '../../lane-pilot/cage-sockets.js';
import { loadWorkstationPolicy } from '../../lane-pilot/policy.js';
import type { WorkstationPolicy } from '../../lane-pilot/types.js';
import { Refusal, inside, type Folder } from './folder.js';
import { bind, forcedSettings, gitMounts, gitPlaces, gitSettings, guardGit, identityOf, refuseSecondNames, type GitPlaces } from './git-data.js';
import { runProcess, type ProcessEnd } from './process.js';
import { findHidden } from './walk.js';

export const BWRAP = '/usr/bin/bwrap';
/** bwrap refuses more than 9,000 arguments; each covered place takes three. */
const MAX_COVERED = 2_500;
/** Files that a command outside can start without naming them: make, npm, compose, scripts. */
const STARTS = /(?:^|\/)(?:(?:gnu)?makefile|package\.json|(?:docker-)?compose[^/]*\.ya?ml)$|\.(?:mk|sh)$|(?:^|\/)scripts\//i;
const CHANGED_MS = 5_000, LINKED_SHOWN = 10;
/** What programs need of the workstation. Everything else is absent: other disks, /opt, /srv, /var, other homes. */
const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc'];
const TMP_BYTES = 1024 * 1024 * 1024;

export interface ClosedSpaceOptions {
  readonly bwrap?: string; readonly home?: string; readonly policy?: WorkstationPolicy;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Largest number of entries checked in one folder at the top of the repository. */
  readonly maxEntries?: number;
  /** Largest number of files checked for a second name. */
  readonly maxFiles?: number;
}

export interface ClosedRequest {
  readonly argv: readonly string[]; readonly network: boolean; readonly gitWrite: boolean;
  /** The folder itself is read-only too: fixed git forms. */
  readonly readOnly?: boolean;
  readonly timeoutMs: number; readonly signal: AbortSignal;
}

/** `covered`: what was empty in the closed space, as paths relative to the folder. */
export type ClosedEnd = ProcessEnd & { readonly notes: readonly string[]; readonly covered: readonly string[] };

export interface ClosedSpace {
  run(request: ClosedRequest): Promise<ClosedEnd>;
  /** Null when commands can run; otherwise the reason of their refusal. */
  missing(): Promise<string | null>;
  /** Files that start programs and changed since a time. Null when the folder could not be read in time. */
  changed(since: number): Promise<string[] | null>;
}

export interface MountPlan {
  readonly folder: Folder; readonly home: string; readonly state: string; readonly policy: WorkstationPolicy;
  readonly env: Readonly<Record<string, string | undefined>>; readonly git: GitPlaces | null;
  /** Covered places, relative to the folder or absolute. */
  readonly files: readonly string[]; readonly folders: readonly string[];
  /** `node_modules` folders. What a command writes there is dropped with `overlay`, refused without it. */
  readonly modules: readonly string[]; readonly overlay: boolean;
  /** Files with a second name: read-only, because the other name can be outside of the folder. */
  readonly linked: readonly string[];
  readonly network: boolean; readonly gitWrite: boolean; readonly readOnly: boolean;
}

/** The published cage, narrowed: no network unless granted, one writable folder, git data and secrets covered. */
export function compileClosedSpace(plan: MountPlan): { readonly args: string[]; readonly env: Record<string, string> } {
  const { folder: { root }, home, state, git } = plan;
  const empty = join(state, 'empty'), emptyFolder = join(state, 'empty-folder');
  const cage = compileCageSocketArgs({
    policy: plan.policy, authorizedRepoRoot: root, hostEnv: plan.env,
    envAdditions: { HOME: home, TERM: 'dumb', NO_COLOR: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', ...forcedSettings(), ...(plan.readOnly || !plan.gitWrite ? { GIT_OPTIONAL_LOCKS: '0' } : {}) },
  });
  if (!cage.ok) throw new Refusal(cage.reason);
  const args = ['--unshare-user', '--disable-userns', '--unshare-uts', '--unshare-cgroup-try', ...(plan.network ? [] : ['--unshare-net']),
    ...SYSTEM.filter((path) => existsSync(path)).flatMap((path) => bind('--ro-bind', path)), '--size', String(TMP_BYTES), '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', ...cage.bwrapArgs, '--tmpfs', home];
  const node = realpathSync(process.execPath);
  if (inside(home, node) !== null) args.push(...bind('--ro-bind', node));
  args.push(...bind('--ro-bind', join(state, 'gitconfig'), join(home, '.gitconfig')));
  args.push(...bind(plan.readOnly ? '--ro-bind' : '--bind', root));
  // A program changed there would start later, outside, and no question could name it.
  if (!plan.readOnly) for (const path of plan.modules.map((rel) => join(root, rel))) args.push(...(plan.overlay ? ['--overlay-src', path, '--tmp-overlay', path] : bind('--ro-bind', path)));
  if (!plan.readOnly) for (const rel of plan.linked) args.push(...bind('--ro-bind', join(root, rel)));
  if (git) args.push(...gitMounts(root, git, plan.gitWrite && !plan.readOnly, empty, emptyFolder));
  else if (existsSync(join(root, '.git'))) args.push(...bind('--ro-bind', join(root, '.git')));
  // Last, so that nothing above shows again what is covered here.
  for (const rel of plan.folders) args.push(...bind('--ro-bind', emptyFolder, resolve(root, rel)));
  for (const rel of plan.files) args.push(...bind('--ro-bind', empty, resolve(root, rel)));
  // The root was made for these mounts only.
  return { args: [...args, '--remount-ro', '/', '--json-status-fd', '3', '--chdir', root, '--'], env: cage.env };
}

/** One closed space per command, so that a file made secret a second ago is covered too. */
export function createClosedSpace(folder: Folder, options: ClosedSpaceOptions = {}): ClosedSpace {
  const bwrap = options.bwrap ?? BWRAP, home = realHome(options.home ?? homedir()), env = options.env ?? process.env;
  const tooLarge = new Set<string>(), limits = { ...(options.maxEntries && { entries: options.maxEntries }), ...(options.maxFiles && { files: options.maxFiles }) };
  let works: Promise<string | null> | undefined, overlay: boolean | undefined;

  const start = async (request: ClosedRequest): Promise<ClosedEnd> => {
    const loaded = options.policy ? { ok: true as const, policy: options.policy } : loadWorkstationPolicy({ env });
    if (!loaded.ok) throw new Refusal(loaded.reason);
    const { policy } = loaded, git = gitPlaces(folder);
    const dotGit = join(folder.root, '.git'), stat = lstatSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Refusal('.git is a link: commands are refused in this folder');
    if (request.gitWrite && !git) throw new Refusal('the git data of this folder is not in a form that can be opened for writing');
    if (git && !request.readOnly) refuseSecondNames(git);
    const hidden = await findHidden(folder, request.signal, tooLarge, limits);
    const masks = masksOf(policy, folder, home);
    const folders = [...new Set([...hidden.folders, ...hidden.unchecked, ...masks.folders])], files = [...new Set([...hidden.files, ...masks.files])];
    if (folders.length + files.length + hidden.linked.length > MAX_COVERED) throw new Refusal(`the folder holds ${folders.length + files.length} secret files and other repositories: too many to cover`);
    const state = mkdtempSync(join(stateRoot(env, home), 'closed-'));
    try {
      writeFileSync(join(state, 'empty'), '', { mode: 0o400 });
      mkdirSync(join(state, 'empty-folder'), { mode: 0o500 });
      writeFileSync(join(state, 'gitconfig'), gitSettings(request.gitWrite ? identityOf(policy, env, home) : {}), { mode: 0o400 });
      const { args, env: inner } = compileClosedSpace({ folder, home, state, policy, env, git, files, folders,
        modules: hidden.modules, linked: hidden.linked, overlay: overlay ??= canOverlay(bwrap),
        network: request.network, gitWrite: request.gitWrite, readOnly: request.readOnly === true });
      const before = git && request.gitWrite ? guardGit(git) : null;
      const end = await runProcess({ file: bwrap, args: [...args, ...request.argv], cwd: '/', env: inner, timeoutMs: request.timeoutMs, signal: request.signal, closed: true });
      const notes = before ? before() : [];
      if (!stat && existsSync(dotGit)) notes.push('The command created git data (.git) in this folder.');
      if (hidden.linked.length > 0 && !request.readOnly) notes.push(`Read-only in the closed space, because each has a second name (hard link): ${hidden.linked.slice(0, LINKED_SHOWN).join(', ')}${hidden.linked.length > LINKED_SHOWN ? ` and ${hidden.linked.length - LINKED_SHOWN} more` : ''}.`);
      if (hidden.unchecked.length > 0) notes.push(`Empty in the closed space, too large to be checked: ${hidden.unchecked.join(', ')}.`);
      return { ...end, notes, covered: [...folders, ...files] };
    } finally { rmSync(state, { recursive: true, force: true }); }
  };
  return {
    run: start,
    async changed(since) {
      const found: string[] = [], changedAt = (path: string): number => {
        // The change time cannot be set by a program. For a link, the file that it names counts too.
        const of = (read: typeof statSync): number => { try { return read(path).ctimeMs; } catch { return 0; } };
        return Math.max(of(lstatSync as typeof statSync), of(statSync));
      };
      try {
        await findHidden(folder, AbortSignal.timeout(CHANGED_MS), tooLarge, limits,
          (rel) => { if (STARTS.test(rel) && changedAt(join(folder.root, rel)) >= since) found.push(rel); });
      } catch { return null; }
      return found.filter((rel) => !rel.endsWith('/') || !found.some((other) => other !== rel && other.startsWith(rel))).sort();
    },
    missing: () => (works ??= start({ argv: ['/bin/true'], network: false, gitWrite: false, timeoutMs: 20_000, signal: new AbortController().signal })
      .then((end) => (end.entered && end.code === 0 ? null : `the closed space does not start (${end.how === 'not-started' ? `${bwrap} is missing` : end.output.trim().slice(0, 300) || `code ${end.code}`})`),
        (error: unknown) => (error instanceof Refusal ? error.message : 'the closed space cannot be prepared'))
      .then((reason) => { if (reason) works = undefined; return reason; })),
  };
}

/** From bwrap 0.11 on. */
const canOverlay = (bwrap: string): boolean => (spawnSync(bwrap, ['--help'], { encoding: 'utf8', timeout: 5_000, env: {} }).stdout ?? '').includes('--tmp-overlay');

const realHome = (home: string): string => { try { return realpathSync(home); } catch { return resolve(home); } };

/** Private folder of the owner, outside the repository and invisible from the closed space. */
export function stateRoot(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const base = env['XDG_STATE_HOME']?.startsWith('/') ? env['XDG_STATE_HOME'] : join(home, '.local', 'state');
  const path = join(base, 'sentropic', 'stp', 'commands');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** What the policy of the workstation covers besides. Its places inside the home are already absent. */
function masksOf(policy: WorkstationPolicy, folder: Folder, home: string): { files: string[]; folders: string[] } {
  const files: string[] = [], folders: string[] = [];
  for (const mask of policy.dlpMasks) {
    const path = resolve(folder.root, mask), rel = inside(folder.root, path), stat = statSync(path, { throwIfNoEntry: false });
    if (!stat || rel === '' || (rel === null && inside(home, path) !== null)) continue;
    (stat.isDirectory() ? folders : files).push(rel ?? path);
  }
  return { files, folders };
}
