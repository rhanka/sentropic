import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Refusal, inside, type Folder } from './folder.js';
import { secretRule } from './secrets.js';

/** Never entered by list and search unless the path asked for is inside: products of tools and scratch folders. */
const SKIPPED = new Set(['node_modules', 'dist', 'build', 'coverage', '.svelte-kit', '.next', '.turbo', '.cache', 'tmp', '.tmp']);

export interface WalkEntry { readonly rel: string; readonly name: string; readonly kind: 'file' | 'folder' | 'link' | 'other'; readonly secret: boolean }

const kindOf = (e: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): WalkEntry['kind'] =>
  e.isFile() ? 'file' : e.isDirectory() ? 'folder' : e.isSymbolicLink() ? 'link' : 'other';

/** Entries of one folder in name order, git data left out. Links are named and never followed. */
export function entriesOf(folder: Folder, rel: string): WalkEntry[] {
  return readdirSync(join(folder.root, rel), { withFileTypes: true })
    .filter((entry) => entry.name.toLowerCase() !== '.git')
    .map((entry) => {
      const child = rel ? `${rel}/${entry.name}` : entry.name, kind = kindOf(entry);
      return { rel: child, name: entry.name, kind, secret: secretRule(child, kind === 'folder' ? 'folder' : 'file') !== null };
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Gives the keyboard its turn every 30 ms, then throws when the owner stopped the call. */
function breather(signal: AbortSignal): () => Promise<void> {
  let last = Date.now();
  return async () => {
    if (Date.now() - last > 30) { await new Promise((done) => { setImmediate(done); }); last = Date.now(); }
    signal.throwIfAborted();
  };
}

/** Walks a folder without blocking the keyboard. `skipped` receives the folders that were not entered. */
export async function* walk(folder: Folder, start: string, signal: AbortSignal, skipped: Set<string>): AsyncGenerator<WalkEntry> {
  const waiting = [start], breathe = breather(signal);
  while (waiting.length > 0) {
    let entries: WalkEntry[];
    try { entries = entriesOf(folder, waiting.pop()!); } catch { continue; }
    const folders: string[] = [];
    for (const entry of entries) {
      await breathe();
      yield entry;
      if (entry.kind !== 'folder' || entry.secret) continue;
      if (SKIPPED.has(entry.name)) skipped.add(entry.name);
      else folders.push(entry.rel);
    }
    waiting.push(...folders.reverse());
  }
}

/** What the closed space must cover, as paths relative to the folder. */
export interface Hidden {
  readonly files: readonly string[];
  readonly folders: readonly string[];
  /** Folders covered because they hold too many entries to be checked. */
  readonly unchecked: readonly string[];
  /** The upper `node_modules` folders: programs start from there, and nobody reads them again. */
  readonly modules: readonly string[];
  /** Files with a second name, in the folder or anywhere on the disk: a change there would change the other one too. */
  readonly linked: readonly string[];
}

export interface HiddenLimits {
  /** Entries of one folder at the top of the repository: with more, it is covered whole. */
  readonly entries?: number;
  /** Files looked at one by one for a second name: with more, commands are refused. */
  readonly files?: number;
}

/** With a working tree, or without one: `config` and `hooks` of both kinds can start programs. */
const isRepository = (names: readonly string[]): boolean => names.includes('.git') || ['HEAD', 'objects', 'refs'].every((name) => names.includes(name));

const MAX_ENTRIES = 100_000, MAX_MODULES = 1_000_000, MAX_FILES = 500_000, MAX_LINKED = 500;

/**
 * Finds the secret files, the secret folders and the other repositories of a folder. Whatever cannot be checked is
 * covered: an unreadable folder, a folder with too many entries. In `node_modules` only the names of secrets count: a
 * package can hold its own git data.
 * `look` receives every entry on the way, a folder with a final slash. The rest of the search is for a command only.
 */
export async function findHidden(folder: Folder, signal: AbortSignal, tooLarge: Set<string>, limits: HiddenLimits = {},
  look?: (rel: string) => void): Promise<Hidden> {
  const { entries: max = MAX_ENTRIES, files: maxFiles = MAX_FILES } = limits;
  const files: string[] = [], folders: string[] = [], unchecked: string[] = [], modules: string[] = [], plain: string[] = [], linked: string[] = [], breathe = breather(signal);
  const scan = async (top: string): Promise<void> => {
    const found = { files: [] as string[], folders: [] as string[], modules: [] as string[], plain: [] as string[] }, waiting = [top];
    let entries = 0;
    while (waiting.length > 0) {
      await breathe();
      const rel = waiting.pop()!;
      let list;
      try { list = readdirSync(join(folder.root, rel), { withFileTypes: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') found.folders.push(rel);
        continue;
      }
      if (isRepository(list.map((entry) => entry.name))) { found.folders.push(rel); continue; }
      if ((entries += list.length) > max) { tooLarge.add(top); unchecked.push(top); return; }
      for (const entry of list) visit(`${rel}/${entry.name}`, entry, found, waiting);
    }
    files.push(...found.files);
    folders.push(...found.folders);
    modules.push(...found.modules);
    for (const rel of found.plain) plain.push(rel);
  };
  const visit = (rel: string, entry: Parameters<typeof kindOf>[0] & { name: string },
    found: { files: string[]; folders: string[]; modules: string[]; plain: string[] }, waiting: string[]): void => {
    const kind = kindOf(entry);
    look?.(kind === 'folder' ? `${rel}/` : rel);
    if (kind === 'folder') {
      if (secretRule(rel, 'folder')) found.folders.push(rel);
      else (entry.name === 'node_modules' ? found.modules : waiting).push(rel);
    } else if (kind === 'file') (secretRule(rel) ? found.files : found.plain).push(rel);
    else if (kind === 'link' && secretRule(rel)) {
      // A link named `.env` gives another file of the folder the role of a secret.
      try {
        const real = realpathSync(join(folder.root, rel)), target = inside(folder.root, real);
        if (target) (statSync(real).isDirectory() ? found.folders : found.files).push(target);
      } catch { /* a link to a missing place shows nothing */ }
    }
  };
  const tops: string[] = [];
  for (const entry of readdirSync(folder.root, { withFileTypes: true })) {
    if (entry.name !== '.git') visit(entry.name, entry, { files, folders, modules, plain }, tops);
  }
  for (const top of tops) {
    if (tooLarge.has(top)) unchecked.push(top);
    else await scan(top);
  }
  // Nothing that a closed command writes there stays, so a list of changes does not need it.
  if (look) return { files, folders, unchecked, modules, linked };
  if (plain.length > maxFiles) throw new Refusal(`the folder holds ${plain.length} files, too many to be checked for a second name: commands are refused`);
  for (const [i, rel] of plain.entries()) {
    if (i % 1_000 === 0) await breathe();
    if ((lstatSync(join(folder.root, rel), { throwIfNoEntry: false })?.nlink ?? 1) < 2) continue;
    if (linked.push(rel) > MAX_LINKED) throw new Refusal(`more than ${MAX_LINKED} files of the folder have a second name (hard links), for example ${rel}: commands are refused`);
  }
  let left = MAX_MODULES;
  for (const top of modules) for (const waiting = [top]; waiting.length > 0;) {
    await breathe();
    const rel = waiting.pop()!;
    let list: ReturnType<typeof entriesOf>;
    try { list = entriesOf(folder, rel); } catch { continue; }
    if ((left -= list.length) < 0) throw new Refusal('node_modules holds too many files to be checked for secrets: commands are refused');
    for (const entry of list) {
      if (entry.secret && entry.kind !== 'link') (entry.kind === 'folder' ? folders : files).push(entry.rel);
      else if (entry.kind === 'folder') waiting.push(entry.rel);
    }
  }
  return { files, folders, unchecked, modules, linked };
}
