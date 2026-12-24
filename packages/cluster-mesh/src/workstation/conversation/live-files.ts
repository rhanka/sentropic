import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { LIVE_BYTES, parseLiveText, type LiveText } from './live-text.js';
import { readRange } from './transcript-file.js';

const directory = constants.O_DIRECTORY | constants.O_NOFOLLOW;
const file = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const owned = (info: Stats, mode: number) => info.uid === process.getuid?.() && (info.mode & 0o7777) === mode;
const privateFile = (info: Stats) => info.isFile() && info.nlink === 1 && owned(info, 0o600);
const pinned = (dir: FileHandle) => '/proc/self/fd/' + dir.fd;
const LEASE_MS = 10_000;
const expired = (info: Stats) => Date.now() - info.mtimeMs > LEASE_MS;
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

function lookup(path: string): Promise<Stats | undefined> {
  return lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
}

/** Walk from the root with each parent pinned. No user-provided component
 * can redirect even a mkdir, unlink or first open through a symbolic link. */
async function openFolder(path: string): Promise<FileHandle> {
  let parent = await open('/', directory);
  try {
    for (const part of path.split('/').filter(Boolean)) {
      if (part === '.' || part === '..') throw new Error('invalid live text folder');
      const child = pinned(parent) + '/' + part;
      const next = await open(child, directory).catch(async error => {
        if (error.code !== 'ENOENT') throw error;
        await mkdir(child, { mode: 0o700 }).catch(fault => { if (fault.code !== 'EEXIST') throw fault; });
        return open(child, directory);
      });
      await parent.close();
      parent = next;
    }
    if (!owned(await parent.stat(), 0o700)) throw new Error('unsafe live text folder');
    return parent;
  } catch (error) { await parent.close(); throw error; }
}

async function removePrivate(path: string, expected?: Stats): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!privateFile(entry) || (expected && (!same(entry, expected) || entry.mtimeMs !== expected.mtimeMs))) return false;
    await unlink(path);
    return true;
  } catch { return false; }
}

/** One request for all local readers. Serialize creation, renewal and removal,
 * including a reopen while the last reader is still detaching. */
class Request {
  users = 0;
  pending = Promise.resolve();
  #dir?: FileHandle;
  #want?: FileHandle;
  #first = true;
  constructor(readonly folder: string, readonly session: string) {}

  get path() { return pinned(this.#dir!) + '/' + this.session; }

  async current(): Promise<Stats | null> {
    if (!this.#want || !this.#dir || !owned(await this.#dir.stat(), 0o700)) return null;
    const info = await this.#want.stat();
    const entry = await lookup(this.path + '.want');
    return privateFile(info) && !info.size && entry && same(entry, info) ? info : null;
  }

  async renew(): Promise<void> {
    if (!this.users || !this.folder) return;
    this.#dir ??= await openFolder(this.folder);
    if (!this.users || !owned(await this.#dir.stat(), 0o700)) return;
    const path = this.path + '.want';
    if (!await this.current()) {
      // A new program takes over once. A displaced reader waits for the
      // successor to close or stop renewing, even if an exclusive open races.
      const first = this.#first;
      this.#first = false;
      await this.#want?.close();
      this.#want = undefined;
      const other = await lookup(path);
      if (other && (!privateFile(other) || other.size || (!first && !expired(other)) ||
          !await removePrivate(path, other))) return;
      await removePrivate(this.path + '.live');
      await removePrivate(this.path + '.part');
      if (!this.users) return;
      this.#want = await open(path, file | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      if (!await this.current()) return;
    }
    if (this.users && this.#want) {
      const now = new Date();
      await this.#want.utimes(now, now);
    }
  }

  async read(): Promise<LiveText | null> {
    try {
      const want = await this.current();
      if (!want || expired(want)) return null;
      const handle = await open(this.path + '.live', file | constants.O_RDONLY);
      try {
        const info = await handle.stat();
        if (!privateFile(info) || !info.size || info.size > LIVE_BYTES) return null;
        const data = await readRange(handle, 0, info.size + 1);
        const current = await this.current();
        return data.length === info.size && current && same(current, want) && !expired(current)
          ? parseLiveText(data, this.session) : null;
      } finally { await handle.close(); }
    } catch { return null; }
  }

  async stop(): Promise<void> {
    if (!this.#dir) return;
    if (this.#want) {
      if (await removePrivate(this.path + '.want', await this.#want.stat())) {
        await removePrivate(this.path + '.part');
        await removePrivate(this.path + '.live');
      }
      await this.#want.close();
      this.#want = undefined;
    }
    this.#first = true;
    await this.#dir.close();
    this.#dir = undefined;
  }
}

export interface LiveReader {
  renew(): Promise<void>;
  read(): Promise<LiveText | null>;
  close(): Promise<void>;
}

export class LiveTextFiles {
  readonly #folder: string;
  readonly #requests = new Map<string, Request>();

  constructor(env: Readonly<Record<string, string | undefined>>) {
    const root = env.XDG_CONFIG_HOME || (env.HOME && env.HOME + '/.config');
    this.#folder = root && isAbsolute(root) && !root.split('/').includes('..') ? root + '/sentropic/live-text' : '';
  }

  follow(session: string): LiveReader {
    const safe = /^[a-z0-9][a-z0-9-]{7,63}$/i.test(session);
    const request = this.#requests.get(session) ?? new Request(safe ? this.#folder : '', session);
    this.#requests.set(session, request);
    request.users++;
    let closed = false;
    return {
      renew: () => {
        if (!closed) request.pending = request.pending.then(() => request.renew()).catch(() => {});
        return request.pending;
      },
      read: async () => {
        const value = closed ? null : await request.read();
        return closed ? null : value;
      },
      close: () => {
        if (!closed && --request.users === 0) {
          request.pending = request.pending.then(() => request.stop()).catch(() => {}).then(() => {
            if (!request.users && this.#requests.get(session) === request) this.#requests.delete(session);
          });
        }
        closed = true;
        return request.pending;
      },
    };
  }
}
