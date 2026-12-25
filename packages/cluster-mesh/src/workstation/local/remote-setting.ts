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

type StopAddress = Pick<RemoteSetting, 'root' | 'configDir'>;
type StopTarget = { runnerId: string | null; slot: string | null };
const checks = ['worker', 'latch', 'purge', 'handoffs', 'authority'] as const;
export type StopCheck = typeof checks[number];
type Recovery = StopAddress & { target?: StopTarget; pending?: readonly StopCheck[] };

// Independent of the switch, usable only to stop an already running worker.
// Never recover permission to start, a site or a process id from this file.
function stopAddress(path: string): Recovery {
  const { root, configDir, target, pending } = privateJson(path);
  if (typeof root !== 'string' || !isAbsolute(root) || typeof configDir !== 'string' || !isAbsolute(configDir)) {
    throw new LocalRefusal('remote-stop-unconfirmed');
  }
  if (target === undefined && pending === undefined) return { root, configDir };
  if (!target || typeof target !== 'object' || !('runnerId' in target) || !('slot' in target) ||
      (target.runnerId !== null && typeof target.runnerId !== 'string') ||
      (target.slot !== null && typeof target.slot !== 'string') ||
      !Array.isArray(pending) || !pending.length || !pending.every(check => checks.includes(check))) {
    throw new LocalRefusal('remote-stop-unconfirmed');
  }
  return { root, configDir, target: { runnerId: target.runnerId, slot: target.slot }, pending };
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
    saveRecovery(path, { root, configDir });
    replaceDurably(path + '.' + value.id, path, JSON.stringify(value) + '\n');
    return value;
  });
}

function saveRecovery(path: string, value: Recovery): void {
  for (const suffix of ['.stop', '.stop.bak']) {
    replaceDurably(path + '.' + randomUUID(), path + suffix, JSON.stringify(value) + '\n');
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
    const target = readRemoteSetting(env);
    if (root !== undefined && (!target || root !== target.root || (id && id !== target.id))) return;
    unlinkSync(path);
    syncDirectory(dirname(path));
    if (target) return { root: target.root, configDir: target.configDir };
  });
}

/** Stop the link even if the service setting could not be withdrawn. The caller still fences its store. */
export function cancelAutomaticStart(root: string, env: RemoteEnvironment, id?: string | null): boolean {
  try {
    // Disable already removed its own switch. It must never remove a later one.
    if (id === null) return readRemoteSetting(env) === null;
    disarmRemote(env, root, id);
    return true;
  } catch { return false; }
}

/** Capture the target and persist the whole obligation before removing the switch.
 * An address left by down or expiry alone never authorizes stopping a manual up. */
export function beginRemoteStop(env: RemoteEnvironment, identify: (dir: string) => StopTarget) {
  const path = location(env);
  if (!lstatSync(dirname(path), { throwIfNoEntry: false })) return;
  assertPrivateDirectory(dirname(path), userId());
  const files = [path + '.stop', path + '.stop.bak'];
  const stamp = (file: string) => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.dev, stat.ino, stat.ctimeNs].join('/');
  };
  if (!stamp(path) && !files.some(stamp)) return;
  return withLockSync(path + '.lock', () => {
    const armed = !!stamp(path);
    if (!armed && !files.some(stamp)) return;
    let recovery: Recovery;
    let unconfirmed = false;
    try {
      let setting;
      try { setting = readRemoteSetting(env); } catch { /* Use the private stop copies. */ }
      if (setting) recovery = { root: setting.root, configDir: setting.configDir };
      else {
        try { recovery = stopAddress(files[0]); }
        catch { recovery = stopAddress(files[1]); unconfirmed = armed; }
      }
      if (armed) {
        recovery = { ...recovery, target: identify(recovery.configDir), pending: checks };
        try { saveRecovery(path, recovery); } catch { unconfirmed = true; }
      }
    } catch { throw new LocalRefusal('remote-stop-unconfirmed'); }
    finally {
      if (armed) {
        unlinkSync(path);
        syncDirectory(dirname(path));
      }
    }
    const saved = recovery;
    const before = files.map(stamp);
    const current = () => !stamp(path) && files.every((file, i) => stamp(file) === before[i]);
    function finish(pending: StopCheck[]) {
      withLockSync(path + '.lock', () => {
        if (!current()) throw new LocalRefusal('remote-stop-unconfirmed');
        if (pending.length) {
          const target = saved.target ?? { runnerId: null, slot: null };
          try { saveRecovery(path, { ...saved, target, pending }); } catch { /* Keep the earlier obligation. */ }
          throw new LocalRefusal('remote-stop-unconfirmed');
        }
        if (unconfirmed) throw new LocalRefusal('remote-stop-unconfirmed');
        for (const [i, file] of files.entries()) if (before[i]) unlinkSync(file);
        syncDirectory(dirname(path));
      });
    }
    return { ...recovery, retry: !armed, current, finish };
  });
}
