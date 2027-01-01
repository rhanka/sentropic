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
const name = ({ kind, rel, from }: Step): string => (from === undefined ? `${kind} ${quoted(rel)}` : `${kind} ${quoted(from)} -> ${quoted(rel)}`);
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
  removed(rel: string): void { this.#modes.delete(rel); }
  mode(rel: string, mode: number): void { this.#modes.set(rel, mode & 0o7777); }
  times(rel: string): void {
    if (this.#observe(rel).id !== null) this.reject(`bash cannot save the times of ${quoted(rel)}`);
  }

  /** State of each touched path that differs from the disk as the script met it. */
  async #differences(fs: IFileSystem, files: ReadonlySet<string>, mount: string) {
    const found: { rel: string; origin: Origin; now: 'absent' | 'folder' | 'file'; bytes?: Buffer; mode: number }[] = [];
    for (const rel of [...this.#touched].sort()) {
      const path = posix.join(mount, rel), origin = this.#origins.get(rel);
      if (!origin) continue; // over the tracking limit: the plan is refused
      if (files.has(path)) {
        const bytes = Buffer.from(await fs.readFileBuffer(path)), { mode } = await fs.stat(path);
        if (sha256(bytes) !== origin.sha || this.#modes.has(rel)) found.push({ rel, origin, now: 'file', bytes, mode });
      } else if (!await fs.exists(path)) {
        if (origin.id !== null) found.push({ rel, origin, now: 'absent', mode: 0 });
      } else {
        const { isDirectory, mode } = await fs.stat(path);
        if (isDirectory && (origin.kind !== 'folder' || this.#modes.has(rel))) found.push({ rel, origin, now: 'folder', mode });
      }
    }
    return found;
  }
  /** Names for a call that is discarded. */
  async names(fs: IFileSystem, files: ReadonlySet<string>, mount: string): Promise<string[]> {
    const all = (await this.#differences(fs, files, mount)).map(({ rel }) => maskText(quoted(rel)));
    return all.length > MAX_CHANGES ? [...all.slice(0, MAX_CHANGES), `and ${all.length - MAX_CHANGES} more`] : all;
  }
}
