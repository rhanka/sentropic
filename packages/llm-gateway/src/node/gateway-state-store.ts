/**
 * Protected file gateway state (L1, spec 6.1/6.2).
 *
 * Owns its layout under an owner-scoped absolute stateDir: directory 0700,
 * `gateway-state.enc` plus lock/quarantine files at 0600 from creation, lock
 * ownership with stale takeover, atomic replace with durable acknowledgement.
 * Ciphertext binds to the mesh keyring key identity under a distinct gateway
 * namespace (AAD); no plaintext key sits next to ciphertext. Missing/wrong
 * key identity, schema mismatch, or corrupt data quarantines with a static
 * error and never resets to an empty store.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import {
  lstat,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  GatewayStateError,
  type GatewayStateStore,
  type StoredState,
} from '../ports/gateway-state.js';

const STATE_FILE = 'gateway-state.enc';
const INITIALIZED_FILE = '.initialized';
const LOCK_FILE = '.lock';
const AAD = 'gateway-state/v1';
const STATE_SCHEMA = 1;

export interface KeyringReader {
  getSecret(key: string): Promise<string | null>;
}

export interface FileStoreOptions {
  readonly stateDir: string;
  readonly keyring: KeyringReader;
  readonly dekKey?: string;
  readonly fsOps?: Partial<typeof import('node:fs/promises')>;
}

interface Envelope {
  readonly v: number;
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

const corrupt = (detail: string): GatewayStateError =>
  new GatewayStateError(`gateway state corrupt (quarantined): ${detail}`, 'CORRUPT');

const isCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && 'code' in error
  && (error as { code?: unknown }).code === code;

/** Seal committed state for `gateway-state.enc` (unit-testable envelope). */
export const sealStateEnvelope = (dekHex: string, state: StoredState): string => {
  const dek = Buffer.from(dekHex, 'hex');
  if (dek.length !== 32) throw corrupt('bad key length');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  cipher.setAAD(Buffer.from(AAD, 'utf8'));
  const data = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(state), 'utf8')),
    cipher.final(),
  ]);
  const envelope: Envelope = {
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return JSON.stringify(envelope);
};

const unsealStateEnvelope = (dekHex: string, raw: string): StoredState => {
  const dek = Buffer.from(dekHex, 'hex');
  if (dek.length !== 32) throw corrupt('bad key length');
  let envelope: Envelope;
  try {
    envelope = JSON.parse(raw) as Envelope;
    if (
      envelope.v !== 1 || typeof envelope.iv !== 'string'
      || typeof envelope.tag !== 'string' || typeof envelope.data !== 'string'
    ) {
      throw new Error('bad envelope');
    }
  } catch {
    throw corrupt('unreadable envelope');
  }
  let plain: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(envelope.iv, 'base64'));
    decipher.setAAD(Buffer.from(AAD, 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    plain = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw corrupt('authentication failed');
  }
  let state: StoredState;
  try {
    state = JSON.parse(plain) as StoredState;
  } catch {
    throw corrupt('unreadable state JSON');
  }
  if (
    !state || state.schemaVersion !== STATE_SCHEMA
    || !Number.isSafeInteger(state.revision) || state.revision < 0
    || typeof state.sessions !== 'object' || state.sessions === null
    || typeof state.receipts !== 'object' || state.receipts === null
    || Array.isArray(state.sessions) || Array.isArray(state.receipts)
    || (state.affinities !== undefined && (!state.affinities || typeof state.affinities !== 'object' || Array.isArray(state.affinities)))
  ) {
    throw corrupt('schema mismatch');
  }
  return state;
};

const emptyState = (): StoredState => ({
  schemaVersion: STATE_SCHEMA,
  revision: 0,
  sessions: {},
  receipts: {},
});

type LockIdentity = { pid?: unknown; token?: unknown; bootId?: unknown; startTime?: unknown };

const bootId = async () => (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();

async function processStart(pid: number): Promise<string | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    return /^[ZXx]$/.test(fields[0] ?? '') ? undefined : fields[19];
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].some((code) => isCode(error, code))) return undefined;
    throw error;
  }
}

async function lockAlive(owner: LockIdentity, boot: string): Promise<boolean> {
  if (typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  if (owner.bootId !== undefined && owner.bootId !== boot) return false;
  const start = await processStart(owner.pid);
  if (!start) return false;
  // A legacy record cannot distinguish a recycled PID from its original owner.
  return owner.startTime === undefined || owner.startTime === start;
}

async function readPrivate(path: string, lock = false, fsReaddir: typeof readdir = readdir): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600
      || (lock && info.size > 4096)) {
      throw new GatewayStateError('gateway file must be private', 'STORE-FAILED');
    }
    if (!lock && info.nlink !== 1) throw new GatewayStateError('gateway file must be private', 'STORE-FAILED');
    if (lock && info.nlink !== 1) {
      // A claim may share an inode with its published name until the claim
      // or retirement fence is removed. Other hard links are refused.
      const name = basename(path), dir = dirname(path);
      const prefix = name.startsWith('.host-lock') ? '.host-lock' : '.lock';
      let matched = false;
      if (info.nlink === 2) {
        for (let scan = 0; scan < 3 && !matched; scan += 1) {
          for (const entry of await fsReaddir(dir)) {
            if (entry === name || !(entry === prefix || entry.startsWith(`${prefix}.retire-`)
              || (entry.startsWith(`${prefix}.`) && entry.endsWith('.claim')))) continue;
            const other = await lstat(join(dir, entry)).catch(() => undefined);
            if (other?.dev === info.dev && other.ino === info.ino) { matched = true; break; }
          }
          if (!matched && scan < 2 && (await file.stat()).nlink !== 2) break;
        }
      }
      const links = (await file.stat()).nlink;
      if (!links) throw Object.assign(new Error('lock disappeared'), { code: 'ENOENT' });
      if (!matched && links !== 1) {
        throw new GatewayStateError('gateway file must be private', 'STORE-FAILED');
      }
    }
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export class FileGatewayStateStore implements GatewayStateStore {
  private readonly stateDir: string;
  private readonly keyring: KeyringReader;
  private readonly dekKey: string;
  private readonly fsOps?: Partial<typeof import('node:fs/promises')>;
  private transaction: Promise<unknown> = Promise.resolve();
  private dekCache: string | null = null;

  constructor(options: FileStoreOptions) {
    if (!options.stateDir || !options.stateDir.startsWith('/')) {
      throw new GatewayStateError('stateDir must be an absolute path', 'STORE-FAILED');
    }
    this.stateDir = options.stateDir;
    this.keyring = options.keyring;
    this.dekKey = options.dekKey ?? 'gateway/state-dek';
    this.fsOps = options.fsOps;
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const info = await lstat(this.stateDir);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) {
      throw new GatewayStateError('gateway directory must be private', 'STORE-FAILED');
    }
  }

  private async dek(): Promise<string> {
    if (this.dekCache) return this.dekCache;
    const secret = await this.keyring.getSecret(this.dekKey);
    if (!secret || !/^[0-9a-f]{64}$/i.test(secret)) {
      throw new GatewayStateError('gateway key identity unavailable', 'KEY-UNAVAILABLE');
    }
    this.dekCache = secret;
    return secret;
  }

  private async quarantine(detail: string): Promise<void> {
    const notice = join(this.stateDir, `.quarantine-${Date.now()}-${randomBytes(4).toString('hex')}.json`);
    await writeFile(notice, JSON.stringify({ error: detail, at: new Date().toISOString() }), {
      flag: 'wx',
      mode: 0o600,
    });
  }

  private async readRaw(): Promise<StoredState> {
    await this.ensureDir();
    let raw: string;
    try {
      raw = await readPrivate(join(this.stateDir, STATE_FILE));
    } catch (error) {
      if (isCode(error, 'ENOENT')) {
        try { await readPrivate(join(this.stateDir, INITIALIZED_FILE)); }
        catch (markerError) {
          if (isCode(markerError, 'ENOENT')) return emptyState();
          throw new GatewayStateError('state initialization evidence unreadable', 'STORE-FAILED');
        }
        throw corrupt('committed state missing');
      }
      throw new GatewayStateError('state file unreadable', 'STORE-FAILED');
    }
    try {
      const state = unsealStateEnvelope(await this.dek(), raw);
      await this.markInitialized();
      return state;
    } catch (error) {
      if (error instanceof GatewayStateError && error.code === 'CORRUPT') {
        await this.quarantine(error.message);
      }
      throw error;
    }
  }

  async load(): Promise<StoredState> {
    await this.ensureDir();
    await this.dek();
    return this.readRaw();
  }

  private async markInitialized(): Promise<void> {
    let handle;
    try { handle = await open(join(this.stateDir, INITIALIZED_FILE), 'wx', 0o600); }
    catch (error) {
      if (!isCode(error, 'EEXIST')) throw new GatewayStateError('state initialization evidence unavailable', 'STORE-FAILED');
      if (await readPrivate(join(this.stateDir, INITIALIZED_FILE)) !== 'gateway-state/v1\n') throw corrupt('initialization evidence invalid');
      return;
    }
    try { await handle.writeFile('gateway-state/v1\n'); await handle.sync(); } finally { await handle.close(); }
    const directory = await open(this.stateDir, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }

  private async sweepDeadLockArtifacts(name: string, fsReaddir: typeof readdir, fsReadFile: (path: string) => Promise<string>, fsUnlink: typeof unlink, boot: string): Promise<void> {
    const entries = await fsReaddir(this.stateDir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!entry.startsWith(`${name}.retire-`) && !(entry.startsWith(`${name}.`) && (entry.endsWith('.claim') || entry.endsWith('.staging')))) continue;
      const entryPath = join(this.stateDir, entry);
      let raw = '';
      try { raw = (await fsReadFile(entryPath)) as string; } catch { continue; }
      let owner: LockIdentity = {};
      try { owner = JSON.parse(raw) ?? {}; } catch { /* incomplete artifact */ }
      if (owner.pid === undefined) {
        // A writer can have created the file without writing its identity yet.
        const pid = /^(\d+)\.[^.]+\.(?:claim|staging)$/.exec(entry.slice(name.length + 1))?.[1];
        if (pid !== undefined) owner = { pid: Number(pid) };
      }
      if (await lockAlive(owner, boot).catch(() => true)) continue;
      await fsUnlink(entryPath).catch(() => undefined);
    }
  }

  private async acquireLock(name = LOCK_FILE): Promise<string> {
    const fsReadFile = (path: string) => this.fsOps?.readFile
      ? this.fsOps.readFile(path, 'utf8')
      : readPrivate(path, true, this.fsOps?.readdir ?? readdir);
    const boot = await bootId();
    const startTime = await processStart(process.pid);
    if (!startTime) throw new GatewayStateError('lock process identity unavailable', 'STORE-FAILED');
    const fsWriteFile = this.fsOps?.writeFile ?? writeFile;
    const fsLink = this.fsOps?.link ?? link; const fsUnlink = this.fsOps?.unlink ?? unlink;
    const fsRename = this.fsOps?.rename ?? rename; const fsReaddir = this.fsOps?.readdir ?? readdir;
    const path = join(this.stateDir, name);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = randomBytes(8).toString('hex');
      const claim = JSON.stringify({ pid: process.pid, token, bootId: boot, startTime, startedAt: Date.now() });
      const claimPath = `${path}.${process.pid}.${token}.claim`;
      try {
        await fsWriteFile(claimPath, claim, { flag: 'wx', mode: 0o600 });
      } catch {
        throw new GatewayStateError('lock claim failed', 'STORE-FAILED');
      }
      try {
        await fsLink(claimPath, path);
        await fsUnlink(claimPath).catch(() => undefined);
        await this.sweepDeadLockArtifacts(name, fsReaddir, fsReadFile, fsUnlink, boot);
        return token;
      } catch (error) {
        if (!isCode(error, 'EEXIST')) {
          await fsUnlink(claimPath).catch(() => undefined);
          throw new GatewayStateError('lock claim failed', 'STORE-FAILED');
        }
      }
      let held = '{}';
      try {
        held = (await fsReadFile(path)) as string;
      } catch (error) {
        await fsUnlink(claimPath).catch(() => undefined);
        if (isCode(error, 'ENOENT')) continue;
        throw new GatewayStateError('lock claim failed', 'STORE-FAILED');
      }
      let parsed: LockIdentity;
      try { parsed = JSON.parse(held) ?? {}; } catch { await fsUnlink(claimPath).catch(() => undefined); throw corrupt('unreadable lock'); }
      const pid = parsed.pid;
      const staleToken = typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : '';
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) { await fsUnlink(claimPath).catch(() => undefined); throw corrupt('invalid lock owner'); }
      if (await lockAlive(parsed, boot)) { await fsUnlink(claimPath).catch(() => undefined); throw new GatewayStateError('state store locked by a live writer', 'CONFLICT'); }
      const fenceKey = (staleToken || String(pid)).replace(/[^a-zA-Z0-9_-]/g, '_');
      let fencePath = join(this.stateDir, `${name}.retire-${fenceKey}`);
      const priorFences: string[] = [];
      let fenced = false; let retryOuter = false;
      while (!fenced) {
        try { await fsLink(claimPath, fencePath); fenced = true; break; }
        catch (error) {
          if (!isCode(error, 'EEXIST')) { await fsUnlink(claimPath).catch(() => undefined); throw new GatewayStateError('lock claim failed', 'STORE-FAILED'); }
          let fenceRaw = '';
          try { fenceRaw = (await fsReadFile(fencePath)) as string; }
          catch (readError) {
            if (isCode(readError, 'ENOENT')) {
              if (((await fsReadFile(path).catch(() => '')) as string) !== held) {
                await fsUnlink(claimPath).catch(() => undefined);
                throw new GatewayStateError('state store locked by a live writer', 'CONFLICT');
              }
              retryOuter = true; break;
            }
            await fsUnlink(claimPath).catch(() => undefined);
            throw new GatewayStateError('lock claim failed', 'STORE-FAILED');
          }
          let owner: LockIdentity = {};
          try { owner = JSON.parse(fenceRaw) ?? {}; } catch { /* incomplete fence */ }
          if (await lockAlive(owner, boot)) {
            await fsUnlink(claimPath).catch(() => undefined);
            throw new GatewayStateError('state store locked by a live writer', 'CONFLICT');
          }
          priorFences.push(fencePath);
          const digest = createHash('sha256').update(`${fencePath}\0${fenceRaw}`, 'utf8').digest('hex').slice(0, 16);
          fencePath = join(this.stateDir, `${name}.retire-${fenceKey}-${priorFences.length}-${digest}`);
        }
      }
      if (retryOuter) { await fsUnlink(claimPath).catch(() => undefined); continue; }
      try {
        const currentRaw = (await fsReadFile(path).catch(() => '')) as string;
        const fenceVerify = (await fsReadFile(fencePath).catch(() => '')) as string;
        if (currentRaw !== held || fenceVerify !== claim) {
          throw new GatewayStateError('state store locked by a live writer', 'CONFLICT');
        }
        await fsRename(claimPath, path);
        for (const oldFence of priorFences) await fsUnlink(oldFence).catch(() => undefined);
        await this.sweepDeadLockArtifacts(name, fsReaddir, fsReadFile, fsUnlink, boot);
        return token;
      } finally {
        await fsUnlink(fencePath).catch(() => undefined);
        await fsUnlink(claimPath).catch(() => undefined);
      }
    }
    throw new GatewayStateError('state store locked by a live writer', 'CONFLICT');
  }

  private async releaseLock(token: string, name = LOCK_FILE): Promise<void> {
    const path = join(this.stateDir, name);
    try {
      const held = JSON.parse(await readPrivate(path, true)) as { token: string };
      if (held.token === token) await unlink(path);
    } catch {
      return;
    }
  }

  async compareAndSet(expectedRevision: number, next: StoredState): Promise<{ revision: number }> {
    const result = this.transaction.then(() => this.commit(expectedRevision, next));
    this.transaction = result.catch(() => undefined);
    return result;
  }

  async claimWriter(): Promise<() => Promise<void>> {
    await this.ensureDir();
    const token = await this.acquireLock('.host-lock');
    return () => this.releaseLock(token, '.host-lock');
  }

  private async commit(expectedRevision: number, next: StoredState): Promise<{ revision: number }> {
    await this.ensureDir();
    const token = await this.acquireLock();
    try {
      const fresh = await this.readRaw();
      if (fresh.revision !== expectedRevision || next.revision !== fresh.revision + 1) {
        throw new GatewayStateError('concurrent write', 'CONFLICT');
      }
      const now = Date.now();
      const referenced = new Set(Object.values(next.receipts).map((receipt) => receipt.sessionRef));
      const sessions = Object.fromEntries(Object.entries(next.sessions).filter(([ref, session]) =>
        referenced.has(ref) || (session.revokedAt === undefined && Date.parse(session.expiresAt) > now)));
      const sealed = sealStateEnvelope(await this.dek(), { ...next, sessions });
      await this.markInitialized();
      const destination = join(this.stateDir, STATE_FILE);
      const temporary = `${destination}.${token}.tmp`;
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(sealed, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, destination);
      const dir = await open(this.stateDir, 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
      return { revision: next.revision };
    } catch (error) {
      if (error instanceof GatewayStateError) throw error;
      throw new GatewayStateError('durable commit failed', 'STORE-FAILED');
    } finally {
      await this.releaseLock(token);
    }
  }

  async inventory(): Promise<{ files: string[] }> {
    await this.ensureDir();
    return { files: await readdir(this.stateDir) };
  }
}
