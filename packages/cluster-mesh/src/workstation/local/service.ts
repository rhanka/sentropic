import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncDirectory } from '../shared/durable.js';
import { LockTimeoutError, withLock } from '../shared/locks.js';
import { classifyLiveness, me, readHostId, type LockRec } from '../shared/succession-lock.js';
import { controlHandler } from './control.js';
import { messagingModule } from './messaging.js';
import { disableRemoteModule, remoteModule } from './remote-module.js';
import { automaticStartEnabled } from './remote-setting.js';
import { ModuleProcess, OPENING_GRACE_MS, STOP_GRACE_MS, type LocalModuleName, type LocalModuleStatus, type ModuleSpec, type SpawnModule,
  type StopOutcome } from './module-process.js';
import { ensurePrivateDirectory, localServicePaths, type LocalServiceName } from './paths.js';
import { listenLocal, LocalRefusal } from './server.js';

export const LOCAL_MODULES: readonly LocalModuleName[] = ['memory', 'messaging', 'remote'];
/** Messaging is delivered off: `cluster-mesh enable messaging` turns it on. */
const ENABLED_BY_DEFAULT: readonly LocalModuleName[] = ['memory'];
const SETTINGS_VERSION = 'sentropic.local-modules/v1';
const LAST_STOP_VERSION = 'sentropic.local-last-stop/v1';
const SETTLE_MS = 25_000;
/** The longest stop, then the wait above. */
export const CONTROL_TIMEOUT_MS = OPENING_GRACE_MS + SETTLE_MS + 4_000;
const LOCK_RECOVERY_MS = 30_000;

type Env = Readonly<Record<string, string | undefined>>;

/** Calls that memory had accepted and may not have written at its last stop. Never their content. */
export interface PossibleLoss {
  readonly at: string;
  /** Null: unknown. */
  readonly messages: number | null;
}

export interface LocalServiceStatus {
  readonly schemaVersion: 'sentropic.local-status/v1';
  readonly pid: number;
  readonly startedAt: string;
  readonly modules: Readonly<Record<LocalModuleName, LocalModuleStatus
    & { readonly enabled: boolean; readonly possibleLoss?: PossibleLoss }>>;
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
      && settings.enabled.every((name) => name !== 'remote' && LOCAL_MODULES.includes(name))) return new Set(settings.enabled);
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
  writeDurably(stateDir, settingsFile(stateDir), { schemaVersion: SETTINGS_VERSION, enabled: [...enabled] });
}

function writeDurably(stateDir: string, file: string, value: object): void {
  const temporary = `${file}.${process.pid}.tmp`;
  const descriptor = openSync(temporary, 'w', 0o600);
  try {
    writeFileSync(descriptor, `${JSON.stringify(value)}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, file);
  syncDirectory(stateDir);
}

const lastStopFile = (stateDir: string): string => join(stateDir, 'last-stop.json');

/** Only a notice: a file that cannot be read must not keep the service from starting. */
function readPossibleLoss(stateDir: string): PossibleLoss | undefined {
  try {
    const { schemaVersion, at, messages } = JSON.parse(readFileSync(lastStopFile(stateDir), 'utf8')) as Record<string, unknown>;
    if (schemaVersion !== LAST_STOP_VERSION || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return undefined;
    return { at, messages: Number.isSafeInteger(messages) ? messages as number : null };
  } catch {
    return undefined;
  }
}

/** The notice stays until memory is stopped again without a loss. */
function recordStop(stateDir: string, { lost, calls }: StopOutcome, previous: PossibleLoss | undefined): PossibleLoss | undefined {
  const loss = lost ? { at: new Date().toISOString(), messages: calls ?? null } : undefined;
  try {
    if (loss) writeDurably(stateDir, lastStopFile(stateDir), { schemaVersion: LAST_STOP_VERSION, ...loss });
    else if (previous) {
      rmSync(lastStopFile(stateDir), { force: true });
      syncDirectory(stateDir);
    }
  } catch {
    process.stderr.write('sentropic-mesh: last-stop-not-recorded\n');
    // The file still holds the notice.
    return loss ?? previous;
  }
  return loss;
}

/** ext4, xfs, btrfs and f2fs: the ones where `shared/locks.ts` recovers the lock of a dead process. */
const RECOVERABLE_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0xf2f52010]);

/**
 * `shared/locks.ts` proves the death of a holder only on these disks, and on a machine with an identity.
 * Elsewhere a killed service would leave a lock that refuses every later start.
 */
export function assertRecoverable(stateDir: string): void {
  if (process.platform !== 'linux' || !RECOVERABLE_FILESYSTEMS.has(statfsSync(stateDir).type >>> 0)) {
    throw new LocalRefusal('local-state-filesystem-unsupported');
  }
  if (readHostId().hostKind !== 'machine-id') throw new LocalRefusal('local-machine-id-missing');
}

/** False when the record itself prevents an answer, for example another machine id: a perfect reading of its process would not help. */
function canBeJudged(holder: LockRec): boolean {
  const probe = () => ({ state: 'S', start: holder.start ?? undefined });
  return classifyLiveness(holder, me(), { protocol: 'identity', probe }).verdict !== 'undecidable';
}

/** One holder per state folder. The lock of a dead holder is recovered, with a proof of its death. */
async function holdingService<T>(stateDir: string, uid: number, action: () => Promise<T>): Promise<T> {
  ensurePrivateDirectory(stateDir, uid);
  const deadline = Date.now() + LOCK_RECOVERY_MS;
  for (;;) {
    try {
      return await withLock(join(stateDir, 'service.lock'), action, { timeoutMs: 1_000 });
    } catch (error) {
      if (!(error instanceof LockTimeoutError)) throw error;
      const holder = error.lastSeenOwner?.provenance;
      // The identity in the lock decides, by the rule of the shared lock: a process number can be used again.
      if (holder && classifyLiveness(holder, me(), { protocol: 'identity' }).verdict === 'live') {
        throw new LocalRefusal('service-already-running');
      }
      // Dead, on a busy disk, or not readable yet, for example while its threads end: its lock may need more than 1 s.
      if ((holder && !canBeJudged(holder)) || Date.now() >= deadline) throw new LocalRefusal('service-lock-not-recovered');
    }
  }
}

/** Changes the setting while the service is stopped. Refuses when it runs. */
export function setModuleOffline(env: Env, uid: number, name: LocalModuleName, on: boolean): Promise<void> {
  const { stateDir } = localServicePaths(env, uid, name === 'remote' ? 'remote' : 'mesh');
  return holdingService(stateDir, uid, async () => {
    if (name === 'remote') {
      if (on) throw new LocalRefusal('remote-terminal-required');
      return disableRemoteModule(env);
    }
    writeEnabled(stateDir, uid, name, on);
  });
}

const MEMORY_ENV = /^(?:HOME|PATH|USER|LOGNAME|SHELL|TZ|TMPDIR|LANG|LC_[A-Z]+|XDG_[A-Z_]+)$/;

/** Memory gets a short list of variables: the ones meant for messaging may hold credentials. */
function memoryModule(env: Env): ModuleSpec {
  const entry = fileURLToPath(new URL('../../memory-host/module-main.js', import.meta.url));
  return {
    name: 'memory',
    serving: 'signal',
    stopGraceMs: STOP_GRACE_MS,
    launch: () => {
      if (!existsSync(entry)) throw new LocalRefusal('memory-not-installed');
      return {
        // The journal stays in memory, about 9.9 KB an event: 1024 would be full near 105,000 events.
        command: process.execPath, args: ['--max-old-space-size=4096', entry],
        env: Object.fromEntries(Object.entries(env).filter(([name]) => MEMORY_ENV.test(name))),
      };
    },
  };
}

export interface ServeOptions {
  readonly env: Env;
  readonly uid: number;
  /** `remote` runs the Remote module alone; `mesh`, the default, runs the other ones. */
  readonly service?: LocalServiceName;
  /** Ends the service. */
  readonly stop: AbortSignal;
  readonly modules?: readonly ModuleSpec[];
  readonly spawnModule?: SpawnModule;
  readonly onReady?: (service: LocalService) => void;
}

/** Runs the service until `stop`. It opens one Unix socket and no network listener. */
export async function serveLocal(options: ServeOptions): Promise<void> {
  const { env, uid, stop, service: unit = 'mesh' } = options;
  const { stateDir, controlSocket } = localServicePaths(env, uid, unit);
  ensurePrivateDirectory(stateDir, uid);
  assertRecoverable(stateDir);
  return holdingService(stateDir, uid, async () => {
    const enabled = new Set(readEnabled(stateDir, uid));
    // Remote has one source of consent. The socket can only wake an already armed worker.
    const isEnabled = (name: LocalModuleName) => name === 'remote' ? automaticStartEnabled(env) : enabled.has(name);
    const modules = new Map((options.modules ?? (unit === 'remote' ? [remoteModule(env)] : [memoryModule(env), messagingModule(env)]))
      .map((spec) => [spec.name, new ModuleProcess(spec, options.spawnModule)] as const));
    const startedAt = new Date().toISOString();
    let possibleLoss = readPossibleLoss(stateDir);
    const stopModule = async (module: ModuleProcess): Promise<void> => {
      const outcome = await module.stop();
      // Memory only: messaging does not count its calls.
      if (outcome && module === modules.get('memory')) possibleLoss = recordStop(stateDir, outcome, possibleLoss);
    };
    const queues = new Map<LocalModuleName, Promise<void>>();
    /** No process may start once the stop has begun: nothing would wait for its end. */
    const refuseWhenStopping = (): void => { if (stop.aborted) throw new LocalRefusal('service-stopping'); };
    /** One change at a time per module, so that two commands cannot start it twice. */
    const change = async (name: LocalModuleName, action: (module: ModuleProcess) => Promise<void>): Promise<LocalServiceStatus> => {
      const module = modules.get(name);
      if (!module) throw new LocalRefusal('module-unknown');
      const next = (queues.get(name) ?? Promise.resolve()).then(() => {
        refuseWhenStopping();
        return action(module);
      });
      queues.set(name, next.catch(() => {}));
      await next;
      await module.settled(SETTLE_MS);
      return service.status();
    };
    const service: LocalService = {
      status: () => ({
        schemaVersion: 'sentropic.local-status/v1', pid: process.pid, startedAt,
        modules: Object.fromEntries([...modules].map(([name, module]) =>
          [name, {
            enabled: isEnabled(name), ...module.status(), ...(name === 'memory' && possibleLoss ? { possibleLoss } : {}),
          }])) as LocalServiceStatus['modules'],
      }),
      enable: (name) => change(name, async (module) => {
        if (name === 'remote') {
          if (!isEnabled(name)) throw new LocalRefusal('remote-terminal-required');
        } else {
          writeEnabled(stateDir, uid, name, true);
          enabled.add(name);
        }
        module.start();
      }),
      disable: (name) => change(name, async (module) => {
        if (name === 'remote') return disableRemoteModule(env, () => stopModule(module));
        writeEnabled(stateDir, uid, name, false);
        enabled.delete(name);
        await stopModule(module);
      }),
      restart: (name) => change(name, async (module) => {
        if (!isEnabled(name)) throw new LocalRefusal('module-disabled');
        await stopModule(module);
        refuseWhenStopping();
        module.start();
      }),
    };
    const control = await listenLocal({
      socketPath: controlSocket, uid, handle: controlHandler(service), callTimeoutMs: CONTROL_TIMEOUT_MS,
    });
    try {
      for (const [name, module] of modules) if (isEnabled(name) && !stop.aborted) module.start();
      options.onReady?.(service);
      if (!stop.aborted) await new Promise<void>((resolve) => { stop.addEventListener('abort', () => resolve(), { once: true }); });
    } finally {
      await Promise.all([control.close(), ...[...modules].map(async ([name, module]) => {
        await queues.get(name);
        await stopModule(module);
      })]);
    }
  });
}
