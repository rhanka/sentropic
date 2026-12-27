import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import {
  chmod,
  lstat,
  open,
  link,
  mkdir,
  readdir,
  readFile,
  stat,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  KeyringAdapter,
  KeyringCasGuard,
  KeyringCasUpdate,
} from '../../service/facade.js';

interface EncryptedRecord {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

const isErrorCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === code;

export class KeyringInsecurePermissionsError extends Error {
  readonly code = 'keyring_insecure_permissions';

  constructor(target: string, expectedMode: number, actualMode: number) {
    super(
      `Encrypted keyring ${target} has insecure permissions: ` +
        `expected 0o${expectedMode.toString(8)}, got 0o${(actualMode & 0o777).toString(8)}`,
    );
    this.name = 'KeyringInsecurePermissionsError';
  }
}

export interface EncryptedFileKeyringOptions {
  masterKey?: Buffer;
  strictFiles?: boolean;
}

export const deriveKeyringMasterKey = (value: string): Buffer => {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  if (/^[A-Za-z0-9+/]{43}=$/.test(trimmed) || /^[A-Za-z0-9+/]{44}$/.test(trimmed)) {
    try {
      const decoded = Buffer.from(trimmed, 'base64');
      if (decoded.length === 32) return decoded;
    } catch {
      // Fall through to the refusal below.
    }
  }
  // No passphrase fallback: a human passphrase through one SHA-256 is
  // offline-brute-forceable and protects long-lived refresh tokens.
  // The key must be 32 bytes as 64 hex chars or 44/43-char base64.
  throw new Error('keyring key must be 32 bytes as 64 hex chars or 44/43-char base64');
};

export const resolveKeyringMasterKey = (envVarName: string): Buffer => {
  const name = envVarName.trim();
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`keyring key env var name is invalid: '${name}'`);
  }
  const value = process.env[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`keyring key env var '${name}' is missing or empty`);
  }
  return deriveKeyringMasterKey(value);
};

export class EncryptedFileKeyring implements KeyringAdapter {
  private readonly directory: string;
  private readonly explicitMasterKey?: Buffer;
  private readonly strictFiles: boolean;

  constructor(
    directory =
      process.env.SENTROPIC_LLM_MESH_KEYRING_DIR ??
      join(homedir(), '.sentropic', 'llm-mesh-keyring'),
    masterKeyOrOptions?: Buffer | EncryptedFileKeyringOptions,
  ) {
    this.directory = directory;
    this.strictFiles = !(masterKeyOrOptions instanceof Uint8Array) && masterKeyOrOptions?.strictFiles === true;
    // The local Buffer stub has no isBuffer; narrow on the Uint8Array root.
    const explicit = masterKeyOrOptions instanceof Uint8Array
      ? Buffer.from(masterKeyOrOptions)
      : masterKeyOrOptions?.masterKey;
    if (explicit !== undefined && explicit.length !== 32) {
      throw new Error('Encrypted keyring master key must be 32 bytes');
    }
    this.explicitMasterKey = explicit;
  }

  async getSecret(key: string): Promise<string | null> {
    let raw: string;
    try {
      if (this.strictFiles) await this.assertDirectoryMode();
      raw = (await this.readRecord(this.secretPath(key))).toString('utf8');
    } catch (error) {
      if (isErrorCode(error, 'ENOENT')) return null;
      throw error;
    }

    const masterKey = await this.readMasterKey(false);
    let record: EncryptedRecord;
    try {
      record = JSON.parse(raw) as EncryptedRecord;
      if (
        record.v !== 1 ||
        typeof record.iv !== 'string' ||
        typeof record.tag !== 'string' ||
        typeof record.data !== 'string'
      ) {
        throw new Error('invalid record');
      }
    } catch {
      throw new Error(`Encrypted keyring record is corrupt for key '${key}'`);
    }

    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        masterKey,
        Buffer.from(record.iv, 'base64'),
      );
      decipher.setAAD(Buffer.from(key, 'utf8'));
      decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(record.data, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new Error(`Encrypted keyring authentication failed for key '${key}'`);
    }
  }

  async setSecret(key: string, secret: string): Promise<void> {
    const record = await this.encryptSecret(key, secret);
    const destination = this.secretPath(key);
    const temporary = `${destination}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
      if (!this.strictFiles) await chmod(destination, 0o600);
    } catch (error) {
      await this.unlinkIfPresent(temporary);
      throw error;
    }
  }

  async setSecretIfAbsent(key: string, secret: string): Promise<boolean> {
    const record = await this.encryptSecret(key, secret);
    const destination = this.secretPath(key);
    const temporary = `${destination}.${randomBytes(8).toString('hex')}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    try {
      try {
        await link(temporary, destination);
      } catch (error) {
        if (isErrorCode(error, 'EEXIST')) return false;
        throw error;
      }
      if (!this.strictFiles) await chmod(destination, 0o600);
      return true;
    } finally {
      await this.unlinkIfPresent(temporary);
    }
  }

  async compareAndSetSecret(
    key: string,
    expected: string | null,
    secret: string,
  ): Promise<boolean> {
    return this.compareAndSetSecrets([{ key, expected, secret }]);
  }

  async compareAndSetSecrets(
    updates: readonly KeyringCasUpdate[],
    guards: readonly KeyringCasGuard[] = [],
  ): Promise<boolean> {
    for (const entry of [...guards, ...updates]) {
      if ((await this.getSecret(entry.key)) !== entry.expected) return false;
    }
    const masterKey = await this.readMasterKey(true);
    return this.withLock(async () => {
      for (const entry of [...guards, ...updates]) {
        if ((await this.getSecret(entry.key)) !== entry.expected) return false;
      }
      const customSetSecret = this.setSecret !== EncryptedFileKeyring.prototype.setSecret;
      const prepared = await Promise.all(updates.map(async (u) => ({
        key: u.key,
        secret: u.secret,
        destination: this.secretPath(u.key),
        payload: JSON.stringify(this.encryptWithKey(masterKey, u.key, u.secret)),
        previous: await this.readRawIfPresent(this.secretPath(u.key)),
      })));
      const committed: { destination: string; previous: Buffer | null }[] = [];
      try {
        for (const item of prepared) {
          if (customSetSecret) await this.setSecret(item.key, item.secret);
          else await this.writeAtomicBytes(item.destination, item.payload);
          committed.push({ destination: item.destination, previous: item.previous });
        }
        return true;
      } catch (error) {
        for (const item of committed.reverse()) {
          if (item.previous === null) await this.unlinkIfPresent(item.destination);
          else await this.writeAtomicBytes(item.destination, item.previous).catch(() => {});
        }
        throw error;
      }
    });
  }

  async deleteSecret(key: string): Promise<void> {
    await this.unlinkIfPresent(this.secretPath(key));
  }

  private secretPath(key: string): string {
    const filename = createHash('sha256').update(key).digest('hex');
    return join(this.directory, `${filename}.json`);
  }

  private encryptWithKey(masterKey: Buffer, key: string, secret: string): EncryptedRecord {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
    cipher.setAAD(Buffer.from(key, 'utf8'));
    const encrypted = Buffer.concat([
      cipher.update(Buffer.from(secret, 'utf8')),
      cipher.final(),
    ]);
    return {
      v: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64'),
    };
  }

  private async encryptSecret(key: string, secret: string): Promise<EncryptedRecord> {
    const masterKey = await this.readMasterKey(true);
    return this.encryptWithKey(masterKey, key, secret);
  }

  private async readRawIfPresent(path: string): Promise<Buffer | null> {
    try {
      return await this.readRecord(path);
    } catch (error) {
      if (isErrorCode(error, 'ENOENT')) return null;
      throw error;
    }
  }

  private async writeAtomicBytes(destination: string, data: string | Uint8Array): Promise<void> {
    const temporary = `${destination}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
      if (!this.strictFiles) await chmod(destination, 0o600);
    } catch (error) {
      await this.unlinkIfPresent(temporary);
      throw error;
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = join(this.directory, '.keyring.lock');
    const deadline = Date.now() + 2_000;
    while (true) {
      try {
        await writeFile(lockPath, '1', { flag: 'wx', mode: 0o600 });
        break;
      } catch (error) {
        if (!isErrorCode(error, 'EEXIST')) throw error;
        const lockStat = await (this.strictFiles ? lstat : stat)(lockPath).catch((cause) => {
          if (this.strictFiles && !isErrorCode(cause, 'ENOENT')) throw cause;
          return null;
        });
        if (lockStat && this.strictFiles) this.assertPrivateFile(lockStat);
        if (lockStat && Date.now() - lockStat.mtimeMs > 30_000) {
          // Break the stale lock by atomically renaming it aside: only one
          // contender can evict a given lock inode, so a slower waiter can
          // never unlink a fresh lock the faster waiter just created.
          const stalePath = `${lockPath}.stale.${randomBytes(8).toString('hex')}`;
          try {
            await rename(lockPath, stalePath);
            const evicted = await (this.strictFiles ? lstat : stat)(stalePath).catch(() => null);
            if (evicted && evicted.ino !== lockStat.ino) {
              // A fresh lock was created after our stat; restore it.
              try { await link(stalePath, lockPath); } catch { /* another lock won */ }
            }
            await this.unlinkIfPresent(stalePath);
          } catch (renameError) {
            if (!isErrorCode(renameError, 'ENOENT')) throw renameError;
          }
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('Encrypted keyring lock acquisition timed out');
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    try {
      return await fn();
    } finally {
      await this.unlinkIfPresent(lockPath);
    }
  }

  private async assertDirectoryMode(): Promise<void> {
    const info = await (this.strictFiles ? lstat : stat)(this.directory).catch((error: unknown) => {
      if (!this.strictFiles && isErrorCode(error, 'ENOENT')) throw new Error('Encrypted keyring master key is missing');
      throw error;
    });
    if ((info.mode & 0o777) !== 0o700 ||
        (this.strictFiles && (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7000) !== 0))) {
      throw new KeyringInsecurePermissionsError('directory', 0o700, info.mode);
    }
  }

  private assertPrivateFile(info: Awaited<ReturnType<typeof lstat>>): void {
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) {
      throw new KeyringInsecurePermissionsError('file', 0o600, info.mode);
    }
  }

  private async readRecord(path: string): Promise<Buffer> {
    if (!this.strictFiles) return readFile(path);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      this.assertPrivateFile(await handle.stat());
      return await handle.readFile();
    } finally { await handle.close(); }
  }

  private async readMasterKey(create: boolean): Promise<Buffer> {
    if (this.explicitMasterKey) {
      if (!create) {
        await this.assertDirectoryMode();
        return this.explicitMasterKey;
      }
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (this.strictFiles) await this.assertDirectoryMode();
      else await this.setModeIfDifferent(this.directory, 0o700);
      return this.explicitMasterKey;
    }
    const path = join(this.directory, '.key');
    if (!create) {
      return this.readExistingMasterKey(path);
    }

    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (this.strictFiles) await this.assertDirectoryMode();
    else await this.setModeIfDifferent(this.directory, 0o700);
    try {
      return await this.loadAndValidateMasterKey(path);
    } catch (error) {
      if (!isErrorCode(error, 'ENOENT')) throw error;
    }

    const entries = await readdir(this.directory);
    if (entries.some((entry) => entry.endsWith('.json'))) {
      throw new Error('Encrypted keyring master key is missing for an existing keyring');
    }

    const candidate = randomBytes(32);
    const temporary = join(
      this.directory,
      `.key.${randomBytes(8).toString('hex')}.tmp`,
    );
    await writeFile(temporary, candidate, { flag: 'wx', mode: 0o600 });
    try {
      await link(temporary, path);
    } catch (error) {
      if (!isErrorCode(error, 'EEXIST')) throw error;
    } finally {
      await this.unlinkIfPresent(temporary);
    }
    if (!this.strictFiles) await this.setModeIfDifferent(path, 0o600);
    return this.loadAndValidateMasterKey(path);
  }

  private async readExistingMasterKey(path: string): Promise<Buffer> {
    await this.assertDirectoryMode();
    try {
      if (!this.strictFiles) {
        const info = await stat(path);
        if ((info.mode & 0o777) !== 0o600) throw new KeyringInsecurePermissionsError('master key', 0o600, info.mode);
      }
      return await this.loadAndValidateMasterKey(path);
    }
    catch (error) {
      if (isErrorCode(error, 'ENOENT')) throw new Error('Encrypted keyring master key is missing');
      throw error;
    }
  }

  private async setModeIfDifferent(path: string, mode: number): Promise<void> {
    if (((await stat(path)).mode & 0o777) !== mode) await chmod(path, mode);
  }

  private async loadAndValidateMasterKey(path: string): Promise<Buffer> {
    const masterKey = await this.readRecord(path);
    if (masterKey.length !== 32) {
      throw new Error('Encrypted keyring master key is corrupt');
    }
    return masterKey;
  }

  private async unlinkIfPresent(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if (!isErrorCode(error, 'ENOENT')) throw error;
    }
  }
}
