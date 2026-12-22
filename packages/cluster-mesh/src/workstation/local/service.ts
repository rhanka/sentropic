import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LockTimeoutError, withLock } from '../shared/locks.js';
import { controlHandler } from './control.js';
import { messagingModule } from './messaging.js';
import { ModuleProcess, stopOnPermanentExit, type LocalModuleName, type LocalModuleStatus, type ModuleSpec }
  from './module-process.js';
import { ensurePrivateDirectory, localServicePaths } from './paths.js';
import { listenLocal, LocalRefusal } from './server.js';

export const LOCAL_MODULES: readonly LocalModuleName[] = ['memory', 'messaging'];
/** Messaging is delivered off: `cluster-mesh enable messaging` turns it on. */
const ENABLED_BY_DEFAULT: readonly LocalModuleName[] = ['memory'];
const SETTINGS_VERSION = 'sentropic.local-modules/v1';
const SETTLE_MS = 25_000;
/** A stop of 15 s at most, then the wait above. */
export const CONTROL_TIMEOUT_MS = 45_000;

type Env = Readonly<Record<string, string | undefined>>;

export interface LocalServiceStatus {
  readonly schemaVersion: 'sentropic.local-status/v1';
  readonly pid: number;
  readonly startedAt: string;
  readonly modules: Readonly<Record<LocalModuleName, LocalModuleStatus & { readonly enabled: boolean }>>;
}

export interface LocalService {
  status(): LocalServiceStatus;
  enable(name: LocalModuleName): Promise<LocalServiceStatus>;
  disable(name: LocalModuleName): Promise<LocalServiceStatus>;
  restart(name: LocalModuleName): Promise<LocalServiceStatus>;
}

const settingsFile = (stateDir: string): string => join(stateDir, 'modules.json');

function readEnabled(stateDir: string, uid: number): ReadonlySet<LocalModuleName> {
  let descriptor: number;
  try {
    descriptor = openSync(settingsFile(stateDir), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set(ENABLED_BY_DEFAULT);
    throw new LocalRefusal('module-settings-invalid');
  }
  try {
    const stat = fstatSync(descriptor);
    const settings = JSON.parse(stat.isFile() && stat.uid === uid ? readFileSync(descriptor, 'utf8') : '') as
      { schemaVersion?: unknown; enabled?: unknown } | null;
    if (settings?.schemaVersion === SETTINGS_VERSION && Array.isArray(settings.enabled)
      && settings.enabled.every((name) => LOCAL_MODULES.includes(name))) return new Set(settings.enabled);
  } catch {
    // Same refusal as a wrong shape: guessing could turn on a module that the owner left off.
  } finally {
    closeSync(descriptor);
  }
  throw new LocalRefusal('module-settings-invalid');
}

function writeEnabled(stateDir: string, uid: number, name: LocalModuleName, on: boolean): void {
  const enabled = new Set(readEnabled(stateDir, uid));
  if (on) enabled.add(name); else enabled.delete(name);
  const temporary = `${settingsFile(stateDir)}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ schemaVersion: SETTINGS_VERSION, enabled: [...enabled] })}\n`, { mode: 0o600 });
  renameSync(temporary, settingsFile(stateDir));
}

/** One holder per state folder. The lock of a dead holder is recovered, with a proof of its death. */
async function holdingService<T>(stateDir: string, uid: number, action: () => Promise<T>): Promise<T> {
  ensurePrivateDirectory(stateDir, uid);
  try {
    return await withLock(join(stateDir, 'service.lock'), action, { timeoutMs: 1_000 });
  } catch (error) {
    throw error instanceof LockTimeoutError ? new LocalRefusal('service-already-running') : error;
  }
}

/** Changes the setting while the service is stopped. Refuses when it runs. */
export function setModuleOffline(env: Env, uid: number, name: LocalModuleName, on: boolean): Promise<void> {
  const { stateDir } = localServicePaths(env, uid);
  return holdingService(stateDir, uid, async () => { writeEnabled(stateDir, uid, name, on); });
}
