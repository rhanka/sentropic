// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join, posix } from 'node:path';
import type { IFileSystem } from './bash-port.js';
import { show, write } from './editing.js';
import { Refusal, at, decode, explain, readAt, readInside, splitPath, withDirectory, type Folder } from './folder.js';
import { sha256 } from './hand.js';
import type { ReadLedger } from './reading.js';
import { SECRET_MASK, byteLength, makeVisible, maskText } from './text.js';

export const MAX_CHANGES = 32;
const MAX_TRACKED = 4096, MAX_TEXT_BYTES = 256 * 1024, MAX_TEXT_LINES = 4096;

/** What a path was on disk when the script first met it. `id` is null for an absence. */
interface Origin { readonly id: string | null; readonly kind: 'absent' | 'file' | 'folder' | 'other'; readonly mode: number; sha?: string; read?: boolean }
type Kind = 'new folder' | 'create' | 'replace' | 'move' | 'delete' | 'remove folder';
interface Step { readonly kind: Kind; readonly rel: string; readonly from?: string; readonly before?: string; readonly after?: string; readonly mode?: number }
/** An immutable list of steps and what the owner sees of it. */
export interface Plan { readonly steps: readonly Step[]; readonly target: string; readonly detail: string; readonly diff: string }
export interface Applied { readonly done: readonly string[]; readonly failed?: string; readonly left: readonly string[] }

const ORDER: readonly Kind[] = ['new folder', 'create', 'replace', 'move', 'delete', 'remove folder'];
const quoted = (rel: string): string => makeVisible(JSON.stringify(rel));
const name = ({ kind, rel, from, mode = 0 }: Step): string => (from === undefined ? `${kind} ${quoted(rel)}` : `${kind} ${quoted(from)} -> ${quoted(rel)}`)
  + (kind === 'create' && mode & 0o111 ? ' (executable mode not saved)' : '');
export const list = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join('\n');

function originOf(stat: BigIntStats | undefined): Origin {
  if (!stat) return { id: null, kind: 'absent', mode: 0 };
  const mode = Number(stat.mode) & 0o7777, place = `${stat.dev}:${stat.ino}`;
  // A folder keeps its identity when its content changes; a file does not.
  return stat.isDirectory() ? { id: `folder:${place}`, kind: 'folder', mode }
    : { id: `${place}:${mode}:${stat.ctimeNs}:${stat.nlink}`, kind: stat.isFile() ? 'file' : 'other', mode };
}
function statOf(path: string): BigIntStats | undefined {
  try { return lstatSync(path, { bigint: true, throwIfNoEntry: false }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined; throw error; }
}

/** Follows what one script does to its overlay, then carries the difference to the folder. */
export class BashChanges {
  /** Set when the script has ended: a late callback of the shell changes nothing more. */
  ended = false;
  readonly #origins = new Map<string, Origin>();
  readonly #touched = new Set<string>();
  readonly #moved = new Map<string, string>();
  readonly #modes = new Map<string, number>();
  /** Folders of the disk that the script removed. It may have made them again. */
  readonly #removed = new Set<string>();
  #refused: string | undefined;
  constructor(readonly folder: Folder, readonly ledger: ReadLedger) {}

  /** Kept even when the script handles the error: its other changes may rest on the one that was refused. */
  reject(reason: string): void { this.#refused ??= reason; }

  #observe(rel: string): Origin {
    let origin = this.#origins.get(rel);
    if (origin) return origin;
    const parent = splitPath(rel)[0];
    if (rel) this.#observe(parent);
    origin = originOf(statOf(join(this.folder.root, rel)));
    if (this.#origins.size < MAX_TRACKED) this.#origins.set(rel, origin);
    else this.reject(`the script uses more than ${MAX_TRACKED} paths`);
    return origin;
  }
  /** Reads a file of the disk and remembers which version the script saw. */
  read(rel: string, load: () => Buffer, byScript = true): Buffer {
    const origin = this.#observe(rel), bytes = load();
    origin.sha ??= sha256(bytes);
    if (byScript) origin.read = true;
    return bytes;
  }
  /** Called before each mutation of a path. Gives the mode of the file on disk, if there is one. */
  before(rel: string, load: () => Buffer): number | undefined {
    const origin = this.#observe(rel);
    if (origin.kind === 'file' && origin.sha === undefined) this.read(rel, load, false);
    for (let path = rel; path; path = splitPath(path)[0]) {
      if (path === rel || this.#origins.get(path)?.id === null) this.#touched.add(path);
    }
    this.#moved.delete(rel);
    return origin.kind === 'file' ? origin.mode & 0o777 : undefined;
  }
  moved(from: string, to: string, unchanged: boolean): void {
    const source = unchanged ? from : this.#moved.get(from), mode = this.#modes.get(from);
    if (source !== undefined) this.#moved.set(to, source);
    if (mode !== undefined) this.#modes.set(to, mode);
  }
  removed(rel: string): void {
    this.#modes.delete(rel);
    if (this.#origins.get(rel)?.kind === 'folder') this.#removed.add(rel);
  }
  mode(rel: string, mode: number): void { this.#modes.set(rel, mode & 0o7777); }
  times(rel: string): void {
    if (this.#observe(rel).id !== null) this.reject(`bash cannot save the times of ${quoted(rel)}`);
  }

  /** State of each touched path that differs from the disk as the script met it. */
  async #differences(fs: IFileSystem, files: ReadonlySet<string>, mount: string) {
    const found: { rel: string; origin: Origin; now: 'absent' | 'folder' | 'file'; bytes?: Buffer; mode: number; again: boolean }[] = [];
    const remade: string[] = [];
    for (const rel of [...this.#touched].sort()) {
      const path = posix.join(mount, rel), origin = this.#origins.get(rel);
      if (!origin) continue; // over the tracking limit: the plan is refused
      const info = await fs.exists(path) ? await fs.stat(path) : undefined;
      if (info?.isDirectory && this.#removed.has(rel)) remade.push(rel);
      // Sorted paths: a folder comes before its content.
      const again = remade.some((folder) => rel === folder || rel.startsWith(`${folder}/`));
      if (files.has(path)) {
        const bytes = Buffer.from(await fs.readFileBuffer(path));
        if (sha256(bytes) !== origin.sha || this.#modes.has(rel) || again) found.push({ rel, origin, now: 'file', bytes, mode: info!.mode, again });
      } else if (!info) {
        if (origin.id !== null) found.push({ rel, origin, now: 'absent', mode: 0, again });
      } else if (info.isDirectory && (origin.kind !== 'folder' || this.#modes.has(rel) || this.#removed.has(rel))) {
        found.push({ rel, origin, now: 'folder', mode: info.mode, again });
      }
    }
    return found;
  }
  /** Names for a call that is discarded. */
  async names(fs: IFileSystem, files: ReadonlySet<string>, mount: string): Promise<string[]> {
    const all = (await this.#differences(fs, files, mount)).map(({ rel }) => maskText(quoted(rel)));
    return all.length > MAX_CHANGES ? [...all.slice(0, MAX_CHANGES), `and ${all.length - MAX_CHANGES} more`] : all;
  }

  /** Checks every step. One that cannot be accepted refuses all of them. */
  async plan(fs: IFileSystem, files: ReadonlySet<string>, mount: string, protect: (rel: string) => void): Promise<Plan | null> {
    if (this.#refused && this.#touched.size > 0) throw new Refusal(`a change was refused during the script: ${this.#refused}`);
    const found = await this.#differences(fs, files, mount), gone = new Set(found.filter(({ now }) => now === 'absent').map(({ rel }) => rel));
    const inside = new Set(found.filter(({ again }) => again).map(({ rel }) => rel)); // of a folder removed, then made again
    const steps: Step[] = [], carried = new Set<string>();
    for (const { rel, origin, now, bytes, mode, again } of found) {
      if (origin.kind === 'other' || (now !== 'absent' && origin.id !== null && origin.kind !== now)) throw new Refusal(`${quoted(rel)} would change its type`);
      const asked = this.#modes.get(rel), fresh = origin.id === null || again;
      if (asked !== undefined && (!fresh ? now !== 'absent' && asked !== origin.mode : now === 'folder' ? (asked & 0o7755) !== 0o755 : (asked & ~0o666) !== 0)) {
        throw new Refusal(`bash cannot save the mode of ${quoted(rel)}`);
      }
      if (now === 'folder') { if (fresh) steps.push({ kind: 'new folder', rel }); continue; }
      if (now === 'absent') continue;
      if (!fresh && sha256(bytes!) === origin.sha) continue; // only the mode was set again
      const from = this.#moved.get(rel);
      if (fresh && from !== undefined && gone.has(from) && !carried.has(from) && !(again && inside.has(from))
        && (asked === undefined || asked === this.#origins.get(from)!.mode)) { carried.add(from); steps.push({ kind: 'move', rel, from }); }
      else if (bytes!.length > MAX_TEXT_BYTES) throw new Refusal(`${quoted(rel)} is larger than ${MAX_TEXT_BYTES / 1024} KiB`);
      else steps.push({ kind: fresh ? 'create' : 'replace', rel, after: decode(bytes!, quoted(rel)), mode: mode & 0o777 });
    }
    for (const { rel, origin, again } of found) {
      if (origin.id !== null && (again || gone.has(rel)) && !carried.has(rel)) steps.push({ kind: origin.kind === 'folder' ? 'remove folder' : 'delete', rel });
    }
    if (steps.length === 0) return null;
    // `rm -r` counts its files; the folders that it empties have a limit of their own.
    const emptied = steps.filter(({ kind }) => kind === 'remove folder').length;
    for (const [count, what] of [[steps.length - emptied, 'changes'], [emptied, 'folder removals']] as const) {
      if (count > MAX_CHANGES) throw new Refusal(`the script makes ${count} ${what}: one call makes at most ${MAX_CHANGES}`);
    }
    const ready = steps.map((step) => this.#withText(step));
    // Additions, then the old content of a folder made again, then its new content. The other removals come last.
    const removal = ({ kind }: Step): boolean => kind === 'delete' || kind === 'remove folder';
    const rank = (step: Step): number => ORDER.indexOf(step.kind) + (inside.has(step.rel) === removal(step) ? 0 : 10);
    ready.sort((a, b) => rank(a) - rank(b) || (a.kind === 'remove folder' ? b.rel.localeCompare(a.rel) : 0));
    this.#verifyAll(ready, protect);
    const used = { lines: 0, bytes: 0 };
    const shown = ready.map((step) => {
      if (step.before === undefined && step.after === undefined) return name(step);
      const { detail, diff } = show(step.rel, step.before ?? '', step.after ?? '', used);
      return `${name(step)}  (${detail}, ${byteLength(step.before ?? '')} -> ${byteLength(step.after ?? '')} bytes)\n${diff}`;
    });
    return Object.freeze({ steps: Object.freeze(ready), target: ready.map(name).join('\n  '), detail: `${ready.length} changes, ${used.lines} lines`, diff: shown.join('\n') });
  }

  /** Adds the text that the step replaces, and refuses what the owner could not judge. */
  #withText(step: Step): Step {
    const source = step.kind === 'move' ? step.from! : step.rel, origin = this.#origins.get(source)!;
    let before: string | undefined;
    if (origin.kind === 'file' && step.kind !== 'create') {
      const known = this.ledger.get(source);
      if (known !== undefined && known !== origin.sha) throw new Refusal(`${quoted(source)} changed since it was read: read it again`);
      if (step.kind !== 'move' && known === undefined && !origin.read) throw new Refusal(`read ${quoted(source)} before you replace or delete it`);
      before = decode(readInside({ ...this.folder, single: true }, source, MAX_TEXT_BYTES).bytes, quoted(source));
    }
    for (const text of [before, step.after, step.rel, step.from]) {
      if (text === undefined) continue;
      if (text.split('\n').length > MAX_TEXT_LINES) throw new Refusal(`${quoted(step.rel)} has more than ${MAX_TEXT_LINES} lines`);
      if (maskText(text) !== text || step.after?.includes(SECRET_MASK)) throw new Refusal(`a change holds a known secret form or ${SECRET_MASK}: bash does not save it`);
    }
    return Object.freeze(step.kind === 'move' || before === undefined ? step : { ...step, before });
  }

  #verify(dir: number, rel: string): void {
    const origin = this.#origins.get(rel)!, [parent, last] = splitPath(rel), changed = new Refusal(`${quoted(rel)} changed since bash used it: read it again`);
    if (originOf(statOf(at(dir, '.'))).id !== this.#origins.get(parent)!.id || originOf(statOf(at(dir, last))).id !== origin.id) throw changed;
    if (origin.kind === 'file' && sha256(readAt(dir, last, quoted(rel), undefined, true).bytes) !== origin.sha) throw changed;
  }
  #verifyAll(steps: readonly Step[], protect: (rel: string) => void): void {
    const leaving = new Set(steps.flatMap(({ kind, rel, from }) => (kind === 'move' ? [from!] : kind === 'delete' || kind === 'remove folder' ? [rel] : [])));
    for (const { kind, rel, from } of steps) {
      for (const path of from === undefined ? [rel] : [from, rel]) {
        protect(path);
        const parent = splitPath(path)[0];
        // A missing parent is a step of its own, checked from the first folder that exists.
        if (this.#origins.get(parent)!.id !== null) withDirectory(this.folder, parent, false, (dir) => this.#verify(dir, path));
      }
      if (kind !== 'remove folder') continue;
      const kept = withDirectory(this.folder, rel, false, (dir) => readdirSync(at(dir, '.'))).some((entry) => !leaving.has(join(rel, entry)));
      if (kept) throw new Refusal(`${quoted(rel)} holds an entry that bash cannot remove`);
    }
  }

  /** Under the lock. Each step is atomic; the first failure stops the others and nothing is rolled back. */
  async apply({ steps }: Plan, protect: (rel: string) => void, gate: () => void): Promise<Applied> {
    gate();
    this.#verifyAll(steps, protect);
    const done: string[] = [];
    for (const [i, step] of steps.entries()) {
      try {
        await new Promise((next) => { setImmediate(next); }); // lets a stop arrive
        this.#one(step, gate);
      } catch (error) { return { done, failed: `${name(step)}: ${explain(error)}`, left: steps.slice(i + 1).map(name) }; }
      for (const rel of [step.rel, step.from]) if (rel !== undefined) this.ledger.delete(rel);
      done.push(name(step));
    }
    return { done, left: [] };
  }

  #one({ kind, rel, from, before, after, mode }: Step, gate: () => void): void {
    const [parent, last] = splitPath(rel), ready = (dir: number, path = rel): void => { this.#verify(dir, path); gate(); };
    if (after !== undefined) {
      write(this.folder, { rel, before: before === undefined ? null : sha256(before), after }, { mode: mode! & 0o666, last: ready });
      return;
    }
    withDirectory(this.folder, parent, false, (dir) => {
      if (kind === 'move') {
        const [source, old] = splitPath(from!);
        withDirectory(this.folder, source, false, (other) => { this.#verify(other, from!); ready(dir); renameSync(at(other, old), at(dir, last)); });
        return;
      }
      ready(dir);
      if (kind === 'delete') unlinkSync(at(dir, last));
      else if (kind === 'remove folder') rmdirSync(at(dir, last));
      else mkdirSync(at(dir, last));
      this.#origins.set(rel, originOf(statOf(at(dir, last))));
    });
  }
}
