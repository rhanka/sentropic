// `memory attach` and `memory detach`: the entries of the memory in the
// configuration of each CLI. Without `--apply` nothing is written. The output
// names files and own entries only, because these files may hold secrets.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, copyFileSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MemoryCommand } from '../cli.js';
import { agyTarget } from './agy.js';
import { claudeTarget } from './claude.js';
import { codexTarget } from './codex.js';
import { AttachRefusal, type AttachMode, type AttachPlace, type AttachTarget } from './edit.js';
import { museTarget } from './muse.js';
import { opencodeTarget } from './opencode.js';
import { vibeTarget } from './vibe.js';

export { hookCommand, type AttachMode, type AttachPlace, type AttachTarget } from './edit.js';

export const ATTACH_TARGETS: ReadonlyMap<string, AttachTarget> = new Map(Object.entries({
  claude: claudeTarget, codex: codexTarget, muse: museTarget, vibe: vibeTarget, agy: agyTarget, opencode: opencodeTarget,
}));

export interface AttachOutcome {
  readonly cli: string;
  /** `planned`: it would change. `absent`: this CLI has no folder on this account. */
  readonly state: 'changed' | 'planned' | 'unchanged' | 'absent' | 'refused';
  readonly file?: string;
  readonly backup?: string;
  readonly entries: readonly string[];
  readonly reason?: string;
}

const readOrAbsent = (file: string): string | undefined => {
  try { return readFileSync(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};

/** The new name reaches the disk. The change is already made, so a file system that refuses this does not undo it. */
const syncFolder = (path: string): void => {
  try {
    const folder = openSync(path, constants.O_RDONLY);
    try { fsyncSync(folder); } finally { closeSync(folder); }
  } catch { /* the file itself is synced */ }
};

/** Replace the file as a whole, with its mode. A change that a CLI wrote before the last check is kept; one written between this check and the rename is lost. */
const replace = (file: string, before: string | undefined, text: string): void => {
  const aside = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(aside, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fchmodSync(fd, before === undefined ? 0o600 : statSync(file).mode & 0o777);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readOrAbsent(file) !== before) throw Object.assign(new Error('changed'), { code: 'attach-file-changed' });
    renameSync(aside, file);
  } catch (error) {
    rmSync(aside, { force: true });
    throw error;
  }
  syncFolder(dirname(file));
};

const changeOne = (cli: string, target: AttachTarget, mode: AttachMode, place: AttachPlace, apply: boolean, now: Date): AttachOutcome => {
  const folder = target.folder(place);
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return { cli, state: 'absent', entries: [] };
  const named = join(folder, target.file);
  // A file kept in another folder behind a link stays there: the link itself is not replaced.
  const file = lstatSync(named, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(named) : named;
  const before = readOrAbsent(file);
  const { text, entries } = target.edit(before, mode);
  if (text === undefined) return { cli, state: 'unchanged', file: named, entries };
  if (!apply) return { cli, state: 'planned', file: named, entries };
  if (before === undefined) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    replace(file, before, text ?? '');
    return { cli, state: 'changed', file: named, entries };
  }
  const backup = `${file}.before-memory-${mode}-${now.toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(file, backup, constants.COPYFILE_EXCL); // keeps the mode
  try {
    if (text === null) rmSync(file);
    else replace(file, before, text);
  } catch (error) {
    rmSync(backup, { force: true });
    throw error;
  }
  return { cli, state: 'changed', file: named, backup, entries };
};

/** One outcome for each CLI. A file in doubt is refused and left as it is; the other CLIs go on. */
export const changeAttachment = (mode: AttachMode, clis: readonly string[], place: AttachPlace, options: { readonly apply: boolean; readonly clock?: () => Date }): readonly AttachOutcome[] =>
  clis.map((cli) => {
    const target = ATTACH_TARGETS.get(cli);
    if (target === undefined) return { cli, state: 'refused', entries: [], reason: 'attach-cli-unknown' };
    try {
      return changeOne(cli, target, mode, place, options.apply, (options.clock ?? (() => new Date()))());
    } catch (error) {
      const code = error instanceof AttachRefusal ? error.code : (error as NodeJS.ErrnoException).code;
      return { cli, state: 'refused', entries: [], reason: typeof code === 'string' ? code : 'attach-failed' };
    }
  });

export interface AttachCommandDeps extends AttachPlace { readonly out: (line: string) => void; readonly err: (line: string) => void; readonly clock?: () => Date }

const NEXT: Readonly<Record<string, string>> = { codex: 'codex: open /hooks once and trust the new entries.' };

/** `attach` and `detach` `[--cli a,b] [--dry-run | --apply]`. Exit codes: 0 done, 1 one CLI refused, 2 wrong arguments. */
export const runAttachCommand = (mode: AttachMode, args: readonly string[], deps: AttachCommandDeps): number => {
  let [clis, apply, dryRun]: [readonly string[], boolean, boolean] = [[...ATTACH_TARGETS.keys()], false, false];
  for (let at = 0; at < args.length; at += 1) {
    if (args[at] === '--apply') apply = true;
    else if (args[at] === '--dry-run') dryRun = true;
    else if (args[at] === '--cli' && args[at + 1] !== undefined) clis = [...new Set(args[at += 1]!.split(','))];
    else clis = [];
  }
  if (clis.length === 0 || (apply && dryRun) || !clis.every((cli) => ATTACH_TARGETS.has(cli))) {
    deps.err(`Usage: ${mode} [--cli ${[...ATTACH_TARGETS.keys()].join(',')}] [--dry-run | --apply]`);
    return 2;
  }
  const outcomes = changeAttachment(mode, clis, deps, { apply, ...(deps.clock === undefined ? {} : { clock: deps.clock }) });
  for (const { cli, state, file, backup, entries, reason } of outcomes) {
    deps.out(`${cli}: ${state}${reason === undefined ? '' : ` (${reason})`}${file === undefined ? '' : ` ${file}`}`);
    if (state === 'planned' || state === 'changed') for (const entry of entries) deps.out(`  ${mode === 'attach' ? '+' : '-'} ${entry}`);
    if (backup !== undefined) deps.out(`  backup ${backup}`);
    if (state === 'changed' && mode === 'attach' && NEXT[cli] !== undefined) deps.out(`  ${NEXT[cli]}`);
  }
  if (!apply) deps.out('Nothing was written. Add --apply to write.');
  return outcomes.some(({ state }) => state === 'refused') ? 1 : 0;
};

/** The two commands, to add to `MEMORY_COMMANDS`. The program gives the home folder and the environment. */
export const createAttachCommands = (place: AttachPlace): { readonly attach: MemoryCommand; readonly detach: MemoryCommand } => {
  const command = (mode: AttachMode): MemoryCommand => async (args, { out, err, clock }) =>
    runAttachCommand(mode, args, { ...place, out, err, ...(clock === undefined ? {} : { clock }) });
  return { attach: command('attach'), detach: command('detach') };
};
