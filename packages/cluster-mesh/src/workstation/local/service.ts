import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LockTimeoutError, withLock } from '../shared/locks.js';
import { controlHandler } from './control.js';
import { messagingModule } from './messaging.js';
import { ModuleProcess, type LocalModuleName, type LocalModuleStatus, type ModuleSpec, type SpawnModule }
  from './module-process.js';
import { ensurePrivateDirectory, localServicePaths } from './paths.js';
import { listenLocal, LocalRefusal } from './server.js';

export const LOCAL_MODULES: readonly LocalModuleName[] = ['memory', 'messaging'];
/** Messaging is delivered off: `cluster-mesh enable messaging` turns it on. */
const ENABLED_BY_DEFAULT: readonly LocalModuleName[] = ['memory'];
const SETTINGS_VERSION = 'sentropic.local-modules/v1';
const SETTLE_MS = 25_000;
/** A stop of 10 s at most, then the wait above. */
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

const MEMORY_ENV = /^(?:HOME|PATH|USER|LOGNAME|SHELL|TZ|TMPDIR|LANG|LC_[A-Z]+|XDG_[A-Z_]+)$/;

/** Memory gets a short list of variables: the ones meant for messaging may hold credentials. */
function memoryModule(env: Env): ModuleSpec {
  const entry = fileURLToPath(new URL('../../memory-host/module-main.js', import.meta.url));
  return {
    name: 'memory',
    serving: 'signal',
    stopGraceMs: 10_000,
    launch: () => {
      if (!existsSync(entry)) throw new LocalRefusal('memory-not-installed');
      return {
        command: process.execPath, args: ['--max-old-space-size=1024', entry],
        env: Object.fromEntries(Object.entries(env).filter(([name]) => MEMORY_ENV.test(name))),
      };
    },
  };
}

export interface ServeOptions {
  readonly env: Env;
  readonly uid: number;
  /** Ends the service. */
  readonly stop: AbortSignal;
  readonly modules?: readonly ModuleSpec[];
  readonly spawnModule?: SpawnModule;
  readonly onReady?: (service: LocalService) => void;
}

/** Runs the service until `stop`. It opens one Unix socket and no network listener. */
export function serveLocal(options: ServeOptions): Promise<void> {
  const { env, uid, stop } = options;
  const { stateDir, controlSocket } = localServicePaths(env, uid);
  return holdingService(stateDir, uid, async () => {
    const enabled = new Set(readEnabled(stateDir, uid));
    const modules = new Map((options.modules ?? [memoryModule(env), messagingModule(env)])
      .map((spec) => [spec.name, new ModuleProcess(spec, options.spawnModule)] as const));
    const startedAt = new Date().toISOString();
    const queues = new Map<LocalModuleName, Promise<void>>();
    /** One change at a time per module, so that two commands cannot start it twice. */
    const change = async (name: LocalModuleName, action: (module: ModuleProcess) => Promise<void>): Promise<LocalServiceStatus> => {
      if (stop.aborted) throw new LocalRefusal('service-stopping');
      const module = modules.get(name)!;
      const next = (queues.get(name) ?? Promise.resolve()).then(() => action(module));
      queues.set(name, next.catch(() => {}));
      await next;
      await module.settled(SETTLE_MS);
      return service.status();
    };
    const service: LocalService = {
      status: () => ({
        schemaVersion: 'sentropic.local-status/v1', pid: process.pid, startedAt,
        modules: Object.fromEntries([...modules].map(([name, module]) =>
          [name, { enabled: enabled.has(name), ...module.status() }])) as LocalServiceStatus['modules'],
      }),
      enable: (name) => change(name, async (module) => {
        writeEnabled(stateDir, uid, name, true);
        enabled.add(name);
        module.start();
      }),
      disable: (name) => change(name, async (module) => {
        writeEnabled(stateDir, uid, name, false);
        enabled.delete(name);
        await module.stop();
      }),
      restart: (name) => change(name, async (module) => {
        if (!enabled.has(name)) throw new LocalRefusal('module-disabled');
        await module.restart();
      }),
    };
    const control = await listenLocal({
      socketPath: controlSocket, uid, handle: controlHandler(service), callTimeoutMs: CONTROL_TIMEOUT_MS,
    });
    try {
      for (const [name, module] of modules) if (enabled.has(name)) module.start();
      options.onReady?.(service);
      if (!stop.aborted) await new Promise<void>((resolve) => { stop.addEventListener('abort', () => resolve(), { once: true }); });
    } finally {
      await Promise.all([control.close(), ...[...modules].map(async ([name, module]) => {
        await queues.get(name);
        await module.stop();
      })]);
    }
  });
}
