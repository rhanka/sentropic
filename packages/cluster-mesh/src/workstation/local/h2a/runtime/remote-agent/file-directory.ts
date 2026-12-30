import {
  closeSync, constants, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  rmSync, statfsSync, unlinkSync, type Stats,
} from 'node:fs';
import { join } from 'node:path';
import { sessionFileId, sessionFileName } from '../../../../../trunk/session-files.js';
import { sessionAttachmentRoot } from '../../../../conversation/session-file-text.js';
import { attachmentInstructions } from './file-types.js';

const attachmentShareId = /^[a-f0-9]{16}$/;
const part = '.upload';
const TMPFS_MAGIC = 0x01021994;
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const uid = process.getuid?.();
const owns = (stat: Stats, mode: number) => stat.uid === uid && (stat.mode & 0o7777) === mode;
const byFd = (fd: number, name = '') => join('/proc/self/fd', String(fd), name);
const exists = (error: unknown) => (error as NodeJS.ErrnoException).code === 'EEXIST';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
function within<T>(path: string, fn: (fd: number) => T, privateMode = true): T {
  const fd = openSync(path, dirFlags);
  try {
    if (privateMode && !owns(fstatSync(fd), 0o700)) throw new Error('invalid attachment directory');
    return fn(fd);
  } finally { closeSync(fd); }
}

function child<T>(parent: number, name: string, create: boolean, fn: (fd: number) => T): T {
  const path = byFd(parent, name);
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (!exists(error)) throw error; }
  }
  return within(path, fn);
}

function noInstructions(fd: number): void {
  if (readdirSync(byFd(fd)).some(name => attachmentInstructions.some(file => file === name.toLowerCase()))) {
    throw new Error('invalid attachment directory');
  }
}
/** Walk through descriptors so an intermediate link cannot redirect a file operation. */
export class AttachmentDirectory {
  readonly root: string;
  constructor(private readonly runtime: string) {
    const root = sessionAttachmentRoot(runtime);
    if (uid === undefined || !root) {
      throw new Error('invalid runtime directory');
    }
    this.root = root;
  }

  #inRoot<T>(fn: (fd: number) => T, checkInstructions = true): T {
    const segments = this.runtime.slice(1).split('/');
    const descend = (fd: number, i: number): T => i < segments.length
      ? within(byFd(fd, segments[i]), next => descend(next, i + 1), i === segments.length - 1)
      : child(fd, 'sentropic-remote', true, app => {
        if (checkInstructions) noInstructions(app);
        return child(app, 'files', true, files => {
          if (checkInstructions) noInstructions(files);
          return fn(files);
        });
      });
    return within('/', fd => descend(fd, 0), false);
  }

  ready(share: string): void {
    this.#inRoot(fd => {
      if (statfsSync(byFd(fd)).type !== TMPFS_MAGIC) throw new Error('attachment storage is not in memory');
      try { child(fd, share, false, noInstructions); }
      catch (error) { if (!missing(error)) throw error; }
    });
  }

  free(): boolean {
    return this.#inRoot(fd => {
      const { type, bavail, blocks } = statfsSync(byFd(fd));
      return type === TMPFS_MAGIC && blocks > 0 && bavail / blocks >= 0.1;
    });
  }

  #file<T>(share: string, id: string, fn: (fd: number) => T): T {
    return this.#inRoot(root => child(root, share, false, dir => {
      noInstructions(dir);
      return child(dir, id, false, fn);
    }));
  }

  create(share: string, id: string): number {
    return this.#inRoot(root => child(root, share, true, dir => {
      noInstructions(dir);
      mkdirSync(byFd(dir, id), { mode: 0o700 });
      return child(dir, id, false, file => openSync(byFd(file, part),
        constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR, 0o600));
    }));
  }

  keep(share: string, id: string, name: string, written: Stats, expires: number): Stats {
    return this.#file(share, id, fd => {
      const from = byFd(fd, part);
      const actual = lstatSync(from);
      if (!actual.isFile() || !owns(actual, 0o600) || actual.nlink !== 1 ||
          actual.ino !== written.ino || actual.dev !== written.dev ||
          actual.size !== written.size || actual.mtimeMs !== written.mtimeMs) throw new Error('attachment replaced');
      const to = byFd(fd, name);
      linkSync(from, to);
      unlinkSync(from);
      futimesSync(fd, expires / 1000, expires / 1000);
      return lstatSync(to);
    });
  }

  check(share: string, id: string, name: string, expected: Stats, expires?: number): void {
    this.#file(share, id, fd => {
      const stat = lstatSync(byFd(fd, name));
      if (!stat.isFile() || !owns(stat, 0o600) || stat.nlink !== 1 || stat.dev !== expected.dev ||
          stat.ino !== expected.ino || stat.size !== expected.size || stat.mtimeMs !== expected.mtimeMs) {
        throw new Error('attachment replaced');
      }
      if (expires !== undefined) futimesSync(fd, expires / 1000, expires / 1000);
    });
  }

  remove(share: string, id?: string): void {
    this.#inRoot(root => {
      if (id === undefined) rmSync(byFd(root, share), { recursive: true, force: true });
      else {
        try { child(root, share, false, fd => rmSync(byFd(fd, id), { recursive: true, force: true })); }
        catch (error) { if (!missing(error)) throw error; }
      }
    }, false);
  }

  retained(live: ReadonlySet<string>, now: number, active: ReadonlySet<string>): number {
    return this.#inRoot(root => {
      let bytes = 0;
      for (const share of readdirSync(byFd(root)).filter(name => attachmentShareId.test(name))) {
        if (!live.has(share)) { rmSync(byFd(root, share), { recursive: true, force: true }); continue; }
        child(root, share, false, dir => {
          for (const id of readdirSync(byFd(dir)).filter(sessionFileId)) {
            if (active.has(id)) continue;
            const path = byFd(dir, id);
            const stat = lstatSync(path);
            if (!stat.isDirectory() || stat.mtimeMs <= now) rmSync(path, { recursive: true, force: true });
            else bytes += within(path, file => readdirSync(byFd(file)).filter(sessionFileName)
              .reduce((size, name) => size + lstatSync(byFd(file, name)).size, 0));
          }
        });
      }
      return bytes;
    }, false);
  }
}
