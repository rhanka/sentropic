import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { parseRefreshChallengeRequest } from '../../node-enrolment/wire.js';
import { resolveEnrolmentRecordPath } from '../enrolment-client/enrolment-record.js';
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

// Independent of the switch, usable only to stop an already running worker.
// Never recover permission to start, a site or a process id from this file.
/** A retry needs only the address. No permission, worker or process id is recovered. */
function stopAddress(path: string): StopAddress | undefined {
  try {
    const { root, configDir } = privateJson(path);
    if (typeof root === 'string' && isAbsolute(root) && typeof configDir === 'string' && isAbsolute(configDir)) {
      return { root, configDir };
    }
  } catch { /* Try the next private copy. */ }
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

/**
 * A missing latch is normal before the first up. A broken or unsafe marker is never permission.
 * `afterDown`: the owner asks at a terminal to open again after an ordinary down, never after another stop.
 */
export function automaticStopReason(root: string, env: RemoteEnvironment, afterDown = false): string | undefined {
  if (!resolveRemoteControlEnabled(env)) return 'remote-disabled';
  if (lstatSync(remoteControlKillFlagFile(root), { throwIfNoEntry: false })) return 'remote-killed';
  const file = resolveShareServingStatePath(root);
  if (lstatSync(file, { throwIfNoEntry: false })) {
    const record = privateJson(file);
    if (afterDown && record.version === 1 && record.serving === false && record.reason === 'down') return;
    if (record.version !== 1 || record.serving !== true || record.requiresFreshUp) return 'remote-latched';
  }
}

export const PHONE_CODE_FILE = 'phone-code.json';

/** A private file of `sentropic-remote`, in its own state folder. */
export function remoteStateFile(env: RemoteEnvironment, name = 'remote.json'): string {
  if (!isAbsolute(env.HOME ?? '') && !isAbsolute(env.XDG_STATE_HOME ?? '')) throw new LocalRefusal('remote-home-required');
  return join(localServicePaths(env, userId(), 'remote').stateDir, name);
}

/** The current interactive enrolment is independent of the automatic start switch. */
export function readActiveRemoteEnrolment(configDir: string) {
  const path = resolveEnrolmentRecordPath(configDir);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const record = privateJson(path);
  const { version, clusterId, publicOrigin, hardExpiresAt, enrolledAt, fingerprint, meshId, tenantId, enrolmentRef, nodeId } = record;
  const origin = typeof publicOrigin === 'string' && URL.canParse(publicOrigin) ? new URL(publicOrigin) : null;
  const binding = origin && parseRefreshChallengeRequest({
    meshId, tenantId, enrolmentRef, nodeId, endpoint: `wss://${origin.host}/trunk/v1`,
  });
  if (version !== 1 || typeof clusterId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(clusterId) ||
      !origin || origin.protocol !== 'https:' || origin.origin !== publicOrigin || !binding ||
      typeof fingerprint !== 'string' || typeof hardExpiresAt !== 'string' || !Number.isFinite(Date.parse(hardExpiresAt)) ||
      typeof enrolledAt !== 'string' || !Number.isFinite(Date.parse(enrolledAt))) {
    throw new LocalRefusal('remote-pairing-invalid');
  }
  return { ...binding, version, clusterId, publicOrigin, hardExpiresAt, enrolledAt, fingerprint };
}

export function readRemoteSetting(env: RemoteEnvironment): RemoteSetting | null {
  const path = remoteStateFile(env);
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

/** Copies made while nothing has changed yet: putting a file back then needs no room on the disk. */
function keepFiles(files: readonly string[]) {
  const copy = (file: string) => file + '.previous';
  const present = files.filter(file => lstatSync(file, { throwIfNoEntry: false }));
  const forget = () => { for (const file of present) try { rmSync(copy(file), { force: true }); } catch { /* Nothing reads it. */ } };
  try { for (const file of present) copyFileSync(file, copy(file)); }
  catch (error) { forget(); throw error; }
  return { forget, restore() {
    for (const file of files) if (present.includes(file)) renameSync(copy(file), file); else rmSync(file, { force: true });
    syncDirectory(dirname(files[0]));
  } };
}

/**
 * The caller has checked terminal consent. Check stops again while serialized with down.
 * `prepare` runs before the switch is written and `open` after it. If a step fails, the files are as before.
 */
export function armRemote(env: RemoteEnvironment,
  select: (previous: RemoteSetting | null) => Omit<RemoteSetting, 'version' | 'id'>,
  steps: { prepare?(): void; open?(): void } = {}): RemoteSetting {
  const path = remoteStateFile(env);
  ensurePrivateDirectory(dirname(path), userId());
  return withLockSync(path + '.lock', () => {
    const previous = readRemoteSetting(env);
    const chosen = select(previous);
    if (previous) {
      if (previous.root !== chosen.root || previous.configDir !== chosen.configDir ||
          previous.clusterId !== chosen.clusterId || previous.pairing !== chosen.pairing) {
        throw new LocalRefusal('remote-already-configured');
      }
    }
    const value = previous ?? { ...chosen, version: 1 as const, id: randomUUID() };
    const kept = keepFiles([...(previous ? [] : [path, path + '.stop', path + '.stop.bak']), join(dirname(path), PHONE_CODE_FILE)]);
    try {
      steps.prepare?.();
      if (!previous) {
        saveRecovery(path, chosen);
        replaceDurably(path + '.' + value.id, path, JSON.stringify(value) + '\n');
      }
      steps.open?.();
    } catch (error) { kept.restore(); throw error; }
    kept.forget();
    return value;
  });
}

function saveRecovery(path: string, { root, configDir }: StopAddress): void {
  for (const suffix of ['.stop', '.stop.bak']) {
    replaceDurably(path + '.' + randomUUID(), path + suffix, JSON.stringify({ root, configDir }) + '\n');
  }
}

function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.ctimeNs].join('/');
}

/** A worker can disarm only its own activation. Disable also needs the address on every retry. */
export function disarmRemote(env: RemoteEnvironment, root?: string, id?: string) {
  // An isolated caller with no service address cannot have armed a module there.
  if (root && !isAbsolute(env.HOME ?? '') && !isAbsolute(env.XDG_STATE_HOME ?? '')) return;
  const path = remoteStateFile(env);
  const dir = dirname(path);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  assertPrivateDirectory(dir, userId());
  const files = [path + '.stop', path + '.stop.bak'];
  return withLockSync(path + '.lock', () => {
    const armed = stamp(path);
    if (!armed && (root !== undefined || !files.some(stamp))) return;
    const setting = root === undefined ? undefined : readRemoteSetting(env);
    if (root !== undefined && (!setting || root !== setting.root || (id && id !== setting.id))) return;
    const saved = stopAddress(files[0]) ?? stopAddress(files[1]);
    const address = setting ?? stopAddress(path) ?? saved;
    if (!address) throw new LocalRefusal('remote-stop-unconfirmed');
    let disarmed = !armed;
    if (armed) {
      try {
        // Keep the switch if it is the only copy and the disk is full.
        if (saved?.root !== address.root || saved.configDir !== address.configDir) saveRecovery(path, address);
        unlinkSync(path);
        rmSync(join(dir, PHONE_CODE_FILE), { force: true });
        syncDirectory(dir);
        disarmed = true;
      } catch (error) {
        if (root !== undefined) throw error;
        // Disable can still close the link. Keep its address for the retry.
      }
    }
    if (root !== undefined) return;

    const remaining = stamp(path);
    const before = files.map(stamp);
    function check() {
      if (stamp(path) !== remaining || files.some((file, i) => stamp(file) !== before[i])) {
        throw new LocalRefusal('remote-stop-unconfirmed');
      }
    }
    function finish() {
      if (!disarmed) throw new LocalRefusal('remote-stop-unconfirmed');
      withLockSync(path + '.lock', () => {
        check();
        for (const [i, file] of files.entries()) if (before[i]) unlinkSync(file);
        syncDirectory(dir);
      });
    }
    return { root: address.root, configDir: address.configDir, check, finish };
  });
}

/** Stop the link even if the service setting could not be withdrawn. The caller still fences its store. */
export function cancelAutomaticStart(root: string, env: RemoteEnvironment, id?: string): boolean {
  try { disarmRemote(env, root, id); return true; }
  catch { return false; }
}
