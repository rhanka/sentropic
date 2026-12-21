import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { verifyRemoteProfile, type RemoteClientProfile, type RemoteProfileTrust } from './schema.js';

export const REMOTE_PROFILE_FILENAME = 'remote-profile.json';

export function resolveProfilePath(stateRootDir: string): string {
  return join(stateRootDir, REMOTE_PROFILE_FILENAME);
}

/** Atomic 0600 write under a 0700 parent directory. */
export function writeAtomicSecretFile(filePath: string, data: Uint8Array | string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function saveVerifiedProfile(stateRootDir: string, rawBytes: Uint8Array): string {
  const target = resolveProfilePath(stateRootDir);
  writeAtomicSecretFile(target, rawBytes);
  return target;
}

export function loadVerifiedProfile(
  stateRootDir: string,
  trust: RemoteProfileTrust,
  now = Date.now(),
): RemoteClientProfile | null {
  const target = resolveProfilePath(stateRootDir);
  if (!existsSync(target)) return null;
  const bytes = new Uint8Array(readFileSync(target));
  return verifyRemoteProfile(bytes, trust, { now });
}
