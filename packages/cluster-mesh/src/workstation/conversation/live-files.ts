import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync,
  type Dir, type Stats,
} from 'node:fs';
import { lstat, mkdir, open, opendir, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { LIVE_BYTES, parseLiveAsk, parseLiveText, type LiveAsk, type LiveText } from './live-text.js';
import { fileKey, readRange } from './transcript-file.js';
import type { ClaudeSource } from './claude-session.js';

const directory = constants.O_DIRECTORY | constants.O_NOFOLLOW;
const file = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const owned = (info: Stats, mode: number) => info.uid === process.getuid?.() && (info.mode & 0o7777) === mode;
const privateFile = (info: Stats, links = 1) => info.isFile() && info.nlink === links && owned(info, 0o600);
const pinned = (dir: FileHandle) => '/proc/self/fd/' + dir.fd;
const LEASE_MS = 10_000;
const expired = (info: Stats) => Date.now() - info.mtimeMs > LEASE_MS;
const sessionId = /^[a-z0-9][a-z0-9-]{7,63}$/i;
const answerId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const liveName = /^(want|live|ask|part)$/;
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

// Presence alone stops answers, including a dangling link. The reply file
// and the marker must be checked in the same pinned directory at publication.
function answersEnabled(folder: string) {
  try { return !!folder && !lstatSync(folder + '/answers.off', { throwIfNoEntry: false }); }
  catch { return false; }
}

function lookup(path: string): Promise<Stats | undefined> {
  return lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
}

/** Walk from the root with each parent pinned. No user-provided component
 * can redirect even a mkdir, unlink or first open through a symbolic link. */
export async function openFolder(path: string): Promise<FileHandle> {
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

export async function removePrivate(path: string, expected?: Stats, links = 1): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!privateFile(entry, links) || (expected && (!same(entry, expected) || entry.mtimeMs !== expected.mtimeMs))) return false;
    await unlink(path);
    return true;
  } catch { return false; }
}

// A stable, local digest lets a step resume across a link cut but not renewal.
const GRANT_BYTES = 64;
async function requestMode(path: string, info: Stats, pinnedWant?: FileHandle, grant?: string) {
  // Reap abandoned pre-upgrade markers. They never authorize a read.
  const retired = !pinnedWant && expired(info) && info.size <= 1;
  if (!privateFile(info) || (!retired && info.size !== GRANT_BYTES && info.size !== GRANT_BYTES + 1)) return;
  const handle = pinnedWant ?? await open(path, file | constants.O_RDONLY);
  try {
    const current = pinnedWant ? info : await handle.stat();
    if (!same(info, current) || !privateFile(current)) return;
    const raw = (await readRange(handle, 0, GRANT_BYTES + 2)).toString();
    if (retired && (raw === '' || raw === '?')) return 'expired';
    if (raw.length !== info.size || !/^[a-f0-9]{64}\??$/.test(raw) || (grant && !raw.startsWith(grant))) return;
    return raw.endsWith('?') ? 'notices' : 'text';
  } finally { if (!pinnedWant) await handle.close(); }
}

async function removeOrphanAsk(base: string) {
  try {
    // Pin the candidate before looking for a successor's notice lease.
    const ask = await lookup(base + '.ask');
    if (!ask || !privateFile(ask)) return;
    const want = await lookup(base + '.want');
    if (want && !expired(want) && await requestMode(base + '.want', want) === 'notices') return;
    await removePrivate(base + '.ask', ask);
  } catch { /* A contested read must not prevent closing the pinned handles. */ }
}

/** An old live file can still belong to an idle, actively watched session.
 * Inspect only the request marker, never an abandoned publication's contents. */
async function expireEntry(folder: string, name: string): Promise<void> {
  const dot = name.indexOf('.');
  const session = name.slice(0, dot);
  const suffix = name.slice(dot + 1);
  const [id, kind, extra] = suffix.split('.');
  const named = extra === undefined && answerId.test(id) && ['part', 'answer', 'taking', 'taken', 'back'].includes(kind);
  if (dot < 0 || !sessionId.test(session) || (!liveName.test(suffix) && !named)) return;
  const path = folder + '/' + name;
  const entry = await lookup(path);
  if (!entry || !expired(entry)) return;
  // A crash can leave both names of a publish or retract. Only remove a
  // second link proved to be the same private inode for this request.
  if (named && (kind === 'answer' || kind === 'taking' || kind === 'taken') && privateFile(entry, 2)) {
    const base = folder + '/' + session + '.' + id;
    if (!await removePrivate(base + '.part', entry, 2) && !await removePrivate(base + '.back', entry, 2)) return;
  } else if (!privateFile(entry)) return;
  if (suffix === 'want') {
    if (!await requestMode(path, entry)) return;
  } else if (!named || kind === 'part') {
    const request = folder + '/' + session + '.want';
    const want = await lookup(request);
    if (want && !expired(want)) {
      const mode = await requestMode(request, want);
      if (mode === 'notices' || (mode === 'text' && suffix !== 'ask')) return;
    }
  }
  await removePrivate(path, entry);
}

export type AnswerFile = { check(retract: boolean, stop?: boolean): 'taken' | 'back' | 'unproved' | null };
type Publication = AnswerFile | 'already-answered' | 'stale-request';

function close(fd: number) { try { closeSync(fd); } catch { /* The result stands. */ } }

/** A hard link publishes all bytes at once and cannot replace a prior answer.
 * Pin both the directory and the inode until the hook or retraction wins. */
function publish(dir: FileHandle, session: string, id: string, body: string): Publication {
  const folder = openSync(pinned(dir) + '/.', directory);
  // The hook's random request UUID lets a later sweep find both names.
  const base = '/proc/self/fd/' + folder + '/' + session + '.' + id;
  const part = base + '.part';
  const answer = base + '.answer';
  const taking = base + '.taking';
  const taken = base + '.taken';
  const back = base + '.back';
  let fd: number | undefined;
  let published = false;
  let partLeft = false;
  function removePart() {
    try {
      const entry = lstatSync(part, { throwIfNoEntry: false });
      if (entry && same(entry, fstatSync(fd!))) unlinkSync(part);
      partLeft = false;
    } catch { partLeft = true; }
  }
  try {
    const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
    if (exists(answer) || exists(taking) || exists(taken) || exists(back)) return 'already-answered';
    fd = openSync(part, file | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeFileSync(fd, body);
    const original = fstatSync(fd);
    if (!privateFile(original)) return 'stale-request';
    const ours = (path: string, links = 1) => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      return entry && same(entry, original) && privateFile(entry, links);
    };
    const withdraw = () => {
      let linked = false;
      try { linkSync(answer, back); linked = true; } catch { /* Never replace an occupied name. */ }
      // Only our successful unlink with a pinned backup proves withdrawal.
      // Still withdraw without proof if the backup name was occupied.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!ours(answer, linked ? 2 : 1) || (linked && !ours(back, 2))) break;
        try { unlinkSync(answer); return linked; } catch { /* Recheck both names before retrying. */ }
      }
      // The hook may have renamed the answer while it had two links.
      if (linked && (ours(back) || (ours(back, 2) && (ours(taking, 2) || ours(taken, 2))))) unlinkSync(back);
      return false;
    };
    const receipt: AnswerFile = {
      check(retract, stop = false) {
        let pending = false;
        try {
          if (partLeft) removePart();
          if (!retract && !answersEnabled('/proc/self/fd/' + folder)) retract = true;
          if (!retract && (partLeft || ours(answer))) { pending = true; return null; }
          const withdrawn = retract && ours(answer) && withdraw();
          if (retract && partLeft && ours(part, 2) && ours(answer, 2)) unlinkSync(answer);
          if (ours(taking)) {
            if (!stop) { pending = true; return null; }
            try { unlinkSync(taking); } catch { /* The hook may have just confirmed. */ }
          }
          const winner = ours(taken) ? taken : withdrawn && ours(back) ? back : undefined;
          if (!winner) return 'unproved';
          try { unlinkSync(winner); } catch { /* The sweep retries cleanup. */ }
          return winner === taken ? 'taken' : 'back';
        } catch { return 'unproved'; }
        finally { if (!pending) { close(fd!); close(folder); } }
      },
    };
    if (!ours(part)) return 'stale-request';
    linkSync(part, answer);
    published = true;
    return receipt;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'already-answered' : 'stale-request';
  } finally {
    // A throw after publication would make the lease report a false refusal.
    if (fd !== undefined) {
      removePart();
      if (!published) close(fd);
    }
    if (!published) close(folder);
  }
}

/** One request for all local readers. Serialize creation, renewal and removal,
 * including a reopen while the last reader is still detaching. */
class Request {
  users = 0;
  notices = 0;
  pending = Promise.resolve();
  #dir?: FileHandle;
  #want?: FileHandle;
  readonly #readings = new WeakMap<object, Stats>();
  #published?: string;
  #first = true;
  #issued = false;
  #scan?: Dir;
  #nextScan = 0;
  constructor(readonly folder: string, readonly session: string, readonly grant: string) {}

  get path() { return pinned(this.#dir!) + '/' + this.session; }

  async current(): Promise<Stats | null> {
    if (!this.#want || !this.#dir || !owned(await this.#dir.stat(), 0o700)) return null;
    const info = await this.#want.stat();
    const path = this.path + '.want';
    if (!await requestMode(path, info, this.#want, this.grant)) return null;
    const entry = await lookup(path);
    return entry && same(entry, info) && entry.size === info.size ? info : null;
  }

  async dropNotices() {
    if (!this.#want) return;
    const current = await this.current();
    if (this.notices) return;
    if (current && current.size > GRANT_BYTES) await this.#want.truncate(GRANT_BYTES);
    await removeOrphanAsk(this.path);
  }

  async #sweep(dir: FileHandle) {
    if (Date.now() < this.#nextScan) return;
    const folder = pinned(dir);
    this.#scan ??= await opendir(folder);
    // Resume from the same cursor so unrelated names cannot starve cleanup.
    for (let i = 0; i < 16 && this.users; i++) {
      const entry = await this.#scan.read();
      if (!entry) {
        this.#nextScan = Date.now() + LEASE_MS;
        await this.#scan.close();
        this.#scan = undefined;
        break;
      }
      if (entry.isFile()) await expireEntry(folder, entry.name);
    }
  }

  async renew(): Promise<void> {
    if (!this.users || !this.folder) return;
    this.#dir ??= await openFolder(this.folder);
    if (!this.users || !owned(await this.#dir.stat(), 0o700)) return;
    const path = this.path + '.want';
    let current = await this.current();
    if (!current) {
      // A new program takes over once. A displaced reader waits for the
      // successor to close or stop renewing, even if an exclusive open races.
      const first = this.#first;
      this.#first = false;
      if (this.#want) await removeOrphanAsk(this.path);
      await this.#want?.close();
      this.#want = undefined;
      const other = await lookup(path);
      if (other && ((!first && !expired(other)) || !await requestMode(path, other) ||
          !await removePrivate(path, other))) return;
      await removePrivate(this.path + '.live');
      await removeOrphanAsk(this.path);
      await removePrivate(this.path + '.part');
      if (!this.users) return;
      this.#want = await open(path, file | constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      this.#issued = true;
      await this.#want.writeFile(this.grant + (this.notices ? '?' : ''));
      current = await this.current();
      if (!current) return;
    }
    if (this.users && this.#want) {
      if (this.notices && current.size === GRANT_BYTES) await this.#want.write('?', GRANT_BYTES);
      if (!this.notices && current.size > GRANT_BYTES) await this.dropNotices();
      const now = new Date();
      await this.#want.utimes(now, now);
      await this.#sweep(this.#dir);
    }
  }

  async read<T extends LiveText | LiveAsk>(suffix: '.live' | '.ask', parse: (bytes: Buffer, session: string) => T | null): Promise<T | null> {
    try {
      const want = await this.current();
      if (!want || expired(want) || (suffix === '.ask' && want.size === GRANT_BYTES)) return null;
      const path = this.path + suffix;
      const handle = await open(path, file | constants.O_RDONLY);
      try {
        const info = await handle.stat();
        if (!privateFile(info) || !info.size || info.size > LIVE_BYTES) return null;
        const data = await readRange(handle, 0, info.size + 1);
        const entry = await lookup(path);
        if (!entry || !privateFile(entry) || !same(entry, info) || entry.mtimeMs !== info.mtimeMs) return null;
        const current = await this.current();
        const value = data.length === info.size && current && same(current, want) && !expired(current) &&
          (suffix !== '.ask' || current.size === GRANT_BYTES + 1)
          ? parse(data, this.session) : null;
        if (value?.grant !== this.grant) return null;
        if (suffix === '.ask') this.#readings.set(value, info);
        return value;
      } finally { await handle.close(); }
    } catch { return null; }
  }

  publish(ask: LiveAsk, id: string, body: string): Publication {
    const reading = this.#readings.get(ask);
    if (!reading || !this.#want || !this.#dir || !this.notices || !answerId.test(id)) return 'stale-request';
    // The hook can still be refreshing .ask after we collected .taken.
    // All readers share this guard, including after an unproved handoff.
    if (this.#published === id) return 'already-answered';
    try {
      const marker = Buffer.alloc(GRANT_BYTES + 1);
      const want = lstatSync(this.path + '.want');
      const latest = lstatSync(this.path + '.ask');
      if (!privateFile(want) || expired(want) || !same(want, fstatSync(this.#want.fd)) || want.size !== marker.length ||
          readSync(this.#want.fd, marker, 0, marker.length, 0) !== marker.length || marker.toString() !== this.grant + '?' ||
          !privateFile(latest) || !same(reading, latest) || latest.ctimeMs !== reading.ctimeMs ||
          latest.size !== reading.size || !owned(fstatSync(this.#dir.fd), 0o700)) return 'stale-request';
      if (!answersEnabled(pinned(this.#dir))) return 'stale-request';
      const receipt = publish(this.#dir, this.session, id, body);
      if (typeof receipt !== 'string') this.#published = id;
      return receipt;
    } catch { return 'stale-request'; }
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
    // A late rename can follow displacement even after renewal closed #want.
    if (this.#issued) await removeOrphanAsk(this.path);
    this.#issued = false;
    this.#first = true;
    await this.#scan?.close();
    this.#scan = undefined;
    await this.#dir.close();
    this.#dir = undefined;
  }
}

export interface LiveReader {
  renew(): Promise<void>;
  read(): Promise<LiveText | null>;
  readAsk(): Promise<LiveAsk | null>;
  publish(ask: LiveAsk, id: string, body: string): Publication;
  close(): Promise<void>;
}

export class LiveTextFiles {
  readonly #folder: string;
  readonly #requests = new Map<string, Request>();

  constructor(env: Readonly<Record<string, string | undefined>>) {
    const root = env.XDG_CONFIG_HOME || (env.HOME && env.HOME + '/.config');
    this.#folder = root && isAbsolute(root) && !root.split('/').includes('..') ? root + '/sentropic/live-text' : '';
  }

  answersEnabled() { return answersEnabled(this.#folder); }

  /** Includes readers already detached by a socket close, even during a reconnect. */
  async settled(): Promise<void> {
    await Promise.all([...this.#requests.values()].map(request => request.pending));
  }

  follow(source: ClaudeSource, identity: string, notices = false): LiveReader {
    const { sessionId: session, pid, procStart, transcript } = source;
    const grant = createHash('sha256').update(identity).digest('hex');
    const key = session + ':' + grant;
    const safe = sessionId.test(session) && identity && transcript;
    const request = this.#requests.get(key) ?? new Request(safe ? this.#folder : '', session, grant);
    this.#requests.set(key, request);
    const matches = (value: LiveText | LiveAsk | null) => value && transcript && value.pid === pid &&
      value.procStart === procStart && value.transcriptPath === transcript.path && value.fileKey === fileKey(transcript);
    request.users++;
    if (notices) request.notices++;
    let closed = false;
    return {
      renew: () => {
        if (!closed) request.pending = request.pending.then(() => request.renew()).catch(() => {});
        return request.pending;
      },
      read: async () => {
        const value = closed ? null : await request.read('.live', parseLiveText);
        return !closed && matches(value) ? value : null;
      },
      readAsk: async () => {
        const value = closed || !notices ? null : await request.read('.ask', parseLiveAsk);
        return !closed && matches(value) ? value : null;
      },
      publish: (ask, id, body) => closed || !notices || !matches(ask) ? 'stale-request' : request.publish(ask, id, body),
      close: () => {
        if (closed) return request.pending;
        closed = true;
        if (notices) request.notices--;
        if (--request.users === 0) {
          request.pending = request.pending.then(() => request.stop()).catch(() => {}).then(() => {
            if (!request.users && this.#requests.get(key) === request) this.#requests.delete(key);
          });
        } else if (notices && !request.notices) {
          request.pending = request.pending.then(() => request.dropNotices()).catch(() => {});
        }
        return request.pending;
      },
    };
  }
}
