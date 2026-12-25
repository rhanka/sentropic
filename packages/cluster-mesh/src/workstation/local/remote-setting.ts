import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { resolveRemoteControlEnabled } from '../consent/env.js';
import { remoteControlKillFlagFile, resolveShareServingStatePath } from '../consent/stop-state.js';
import { withLockSync } from '../shared/locks.js';
import { replaceDurably, syncDirectory } from './h2a/runtime/identity/durable.js';
import { assertPrivateDirectory, ensurePrivateDirectory, localServicePaths } from './paths.js';
import { LocalRefusal } from './server.js';

export type RemoteEnvironment = Readonly<Record<string, string | undefined>>;

/** This is the sole automatic start switch. It contains no key, endpoint, shell environment or share list. */
export interface RemoteSetting {
  readonly version: 1;
  readonly root: string;
  readonly configDir: string;
  readonly clusterId: string;
  readonly pairing: string;
  readonly legacyServing?: string;
  readonly id: string;
}

type StopAddress = Pick<RemoteSetting, 'root' | 'configDir'> & { readonly unconfirmed?: true };

// Independent of the switch, usable only to stop an already running worker.
// Never recover permission to start, a site or a process id from this file.
function stopAddress(path: string): StopAddress {
  const { root, configDir } = privateJson(path);
  if (typeof root !== 'string' || !isAbsolute(root) || typeof configDir !== 'string' || !isAbsolute(configDir)) {
    throw new LocalRefusal('remote-stop-unconfirmed');
  }
  return { root, configDir };
}

export function userId(): number {
  const uid = process.getuid?.();
  if (!uid || process.geteuid?.() !== uid) throw new LocalRefusal('remote-user-required');
  return uid;
}

/** Inspect the opened file, including the path to it. Never block on a FIFO. */
export function privateJson(path: string, maxBytes = 64 * 1024): Record<string, unknown> {
  const uid = userId();
  assertPrivateDirectory(dirname(path), uid);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.uid === uid && (stat.mode & 0o7777) === 0o600 && stat.nlink === 1 &&
        stat.size <= maxBytes && realpathSync(path) === path) {
      const value = JSON.parse(readFileSync(fd, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    }
    throw new LocalRefusal('remote-file-unsafe');
  } finally { closeSync(fd); }
}

/** A missing latch is normal before the first up. A broken or unsafe marker is never permission. */
export function automaticStopReason(root: string, env: RemoteEnvironment): string | undefined {
  if (!resolveRemoteControlEnabled(env)) return 'remote-disabled';
  if (lstatSync(remoteControlKillFlagFile(root), { throwIfNoEntry: false })) return 'remote-killed';
  const file = resolveShareServingStatePath(root);
  if (lstatSync(file, { throwIfNoEntry: false })) {
    const record = privateJson(file);
    if (record.version !== 1 || record.serving !== true || record.requiresFreshUp) return 'remote-latched';
  }
}

function location(env: RemoteEnvironment): string {
  if (!isAbsolute(env.HOME ?? '') && !isAbsolute(env.XDG_STATE_HOME ?? '')) throw new LocalRefusal('remote-home-required');
  return join(localServicePaths(env, userId()).stateDir, 'remote.json');
}

export function readRemoteSetting(env: RemoteEnvironment): RemoteSetting | null {
  const path = location(env);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const { version, root, configDir, clusterId, pairing, legacyServing, id } = privateJson(path);
  if (version !== 1 || typeof root !== 'string' || !isAbsolute(root) || typeof configDir !== 'string' ||
      !isAbsolute(configDir) || typeof clusterId !== 'string' || !clusterId.trim() ||
      typeof pairing !== 'string' || !/^[a-f0-9]{64}$/.test(pairing) ||
      (legacyServing !== undefined && (typeof legacyServing !== 'string' || !/^[a-f0-9]{64}$/.test(legacyServing))) ||
      typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new LocalRefusal('remote-setting-invalid');
  return { version, root, configDir, clusterId, pairing, id, ...(legacyServing && { legacyServing }) };
}

export function automaticStartEnabled(env: RemoteEnvironment, root?: string): boolean {
  try {
    const selection = readRemoteSetting(env);
    return selection !== null && (root === undefined || root === selection.root);
  } catch { return false; }
}

/** The caller has checked terminal consent. Check stops again while serialized with down. */
export function armRemote(env: RemoteEnvironment,
  select: (previous: RemoteSetting | null) => Omit<RemoteSetting, 'version' | 'id'>): RemoteSetting {
  const path = location(env);
  ensurePrivateDirectory(dirname(path), userId());
  return withLockSync(path + '.lock', () => {
    const previous = readRemoteSetting(env);
    const chosen = select(previous);
    if (previous) {
      if (previous.root !== chosen.root || previous.configDir !== chosen.configDir ||
          previous.clusterId !== chosen.clusterId || previous.pairing !== chosen.pairing) {
        throw new LocalRefusal('remote-already-configured');
      }
      return previous;
    }
    const value = { ...chosen, version: 1 as const, id: randomUUID() };
    const { root, configDir } = chosen;
    for (const suffix of ['.stop', '.stop.bak']) {
      replaceDurably(path + '.' + value.id, path + suffix, JSON.stringify({ root, configDir }) + '\n');
    }
    replaceDurably(path + '.' + value.id, path, JSON.stringify(value) + '\n');
    return value;
  });
}

/** On retry, check the previous worker without stopping a later manual start. */
export function previousRemoteConfigDir(env: RemoteEnvironment): string | undefined {
  const path = location(env);
  if (!lstatSync(path + '.stop', { throwIfNoEntry: false }) &&
      !lstatSync(path + '.stop.bak', { throwIfNoEntry: false })) return;
  try { return stopAddress(path + '.stop').configDir; }
  catch {
    try { return stopAddress(path + '.stop.bak').configDir; }
    catch { throw new LocalRefusal('remote-stop-unconfirmed'); }
  }
}

/** A late exit of one worker cannot disarm a later confirmation. */
export function disarmRemote(env: RemoteEnvironment, root?: string, id?: string): StopAddress | undefined {
  // An isolated caller with no service address cannot have armed a module there.
  if (root && !isAbsolute(env.HOME ?? '') && !isAbsolute(env.XDG_STATE_HOME ?? '')) return;
  const path = location(env);
  if (!lstatSync(dirname(path), { throwIfNoEntry: false })) return;
  assertPrivateDirectory(dirname(path), userId());
  return withLockSync(path + '.lock', () => {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    let target: (StopAddress & { id?: string }) | null = null;
    try { target = readRemoteSetting(env); }
    catch (error) {
      if (root !== undefined) throw error;
      try { target = stopAddress(path + '.stop'); } catch { /* Still cancel retries below. */ }
    }
    if (root !== undefined && (!target || root !== target.root || (id && id !== target.id))) return;
    unlinkSync(path);
    syncDirectory(dirname(path));
    if (target) return { root: target.root, configDir: target.configDir };
    try { return { ...stopAddress(path + '.stop.bak'), unconfirmed: true as const }; }
    catch { throw new LocalRefusal('remote-stop-unconfirmed'); }
  });
}

/** Stop the link even if the service setting could not be withdrawn. The caller still fences its store. */
export function cancelAutomaticStart(root: string, env: RemoteEnvironment, id?: string): boolean {
  try {
    disarmRemote(env, root, id);
    return true;
  } catch { return false; }
}

/** A slow stop must not erase the recovery addresses of a later activation. */
export function stopCleanup(env: RemoteEnvironment): () => void {
  const path = location(env);
  const files = [path + '.stop', path + '.stop.bak'];
  const stamp = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false })?.ctimeNs;
  const before = files.map(stamp);
  return () => {
    if (before.every(value => value === undefined)) return;
    withLockSync(path + '.lock', () => {
      if (lstatSync(path, { throwIfNoEntry: false }) || files.some((file, i) => stamp(file) !== before[i])) return;
      for (const [i, file] of files.entries()) if (before[i] !== undefined) unlinkSync(file);
      syncDirectory(dirname(path));
    });
  };
}
