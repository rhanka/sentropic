import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { callLocalSocket, LocalCallError } from './client.js';
import type { LocalModuleName, LocalModuleStatus } from './module-process.js';
import type { LocalServiceStatus, PossibleLoss } from './service.js';
import { localServicePaths, type LocalServiceName } from './paths.js';

/** What `cluster enroll` asks of the person and of the network. */
export interface EnrollmentInteraction {
  readonly interactive: boolean;
  readonly ask: (message: string) => Promise<string>;
  readonly readPhoneCallback?: (prompt: string, signal: AbortSignal) => Promise<string>;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}

export interface LocalCliDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly uid: number;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Runs `cluster-mesh memory ...`. */
  readonly memory: (argv: readonly string[], deps: LocalCliDeps) => Promise<number>;
  /** Runs `cluster-mesh pages follow ...`. */
  readonly pagesFollow: (argv: readonly string[], deps: LocalCliDeps) => Promise<number>;
  readonly enrollment?: EnrollmentInteraction;
  readonly accounts?: (argv: readonly string[], deps: LocalCliDeps) => Promise<number>;
  /** Ends `serve`. */
  readonly stop: () => AbortSignal;
  /** Runs `systemctl --user ...`. */
  readonly systemctl?: (args: readonly string[]) => Promise<number>;
}

/** What the service commands need of the CLI deps. */
export type LocalServiceDeps = Pick<LocalCliDeps, 'env' | 'uid' | 'out' | 'err' | 'stop' | 'systemctl'>;

const [DONE, FAILED, USAGE, ALREADY_RUNNING] = [0, 1, 2, 3];
export { DONE, FAILED, USAGE };
export const USAGE_TEXT = `Usage: cluster-mesh <command>
  serve                              run the local service, sentropic-mesh
  status [remote] [--json]           show the service and its modules, or sentropic-remote
  doctor                             check the folders, the service and its modules
  enable|disable|restart <module>    module: memory or messaging
  disable|restart remote             enable from a paired terminal with h2a remote autostart --confirm autostart
  cluster enroll                     link this workstation to a Remote site
  remote run                         run the Remote service, sentropic-remote
  remote stop                        stop it and keep the shares for its next start
  remote uninstall                   end every share, then remove the unit file
  memory <command>                   commands of the memory module
  portfolio <command>                portfolios, repositories and roles shown on your Remote pages
  accounts [--json]                  show subscription account usage
  pages follow --site <origin> --page <artifactId> --as <instance> [--once] [--root <folder>]`;

/** SIGHUP too: a closed terminal must end the service cleanly, and never its sessions. */
function stopOnSignal(): AbortSignal {
  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => controller.abort());
  return controller.signal;
}

/** The defaults a local command starts from. */
export function defaultLocalServiceDeps(): LocalServiceDeps {
  return {
    env: process.env, uid: process.getuid?.() ?? -1, stop: stopOnSignal,
    out: (line) => { process.stdout.write(`${line}\n`); }, err: (line) => { process.stderr.write(`${line}\n`); },
  };
}

/** Every error of this folder has a stable code. A message is never printed: it may quote private data. */
function codeOf(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'internal-error';
}

/** What the owner must repair is said in words too. */
const REPAIRS: Readonly<Record<string, string>> = {
  'local-machine-id-missing': '/etc/machine-id is absent, empty or not valid',
  'service-lock-not-recovered': 'nothing proves whether the holder of service.lock still runs: check that no other '
    + '`cluster-mesh serve` runs, then delete service.lock in the state folder, by default ~/.local/state/sentropic/mesh '
    + '(sentropic/remote for the Remote service)',
  'remote-stop-unconfirmed': 'Remote may still run. Try `h2a remote down`. For a legacy address without a lock, run `h2a remote kill`',
};
export function explain(error: unknown, module?: string): string {
  const code = codeOf(error);
  if (code === 'module-unknown') {
    return `${code} (${module === 'remote' ? 'sentropic-mesh does not run Remote: the sentropic-remote service does'
      : 'sentropic-remote runs Remote only: the sentropic-mesh service runs memory and messaging'})`;
  }
  return REPAIRS[code] ? `${code} (${REPAIRS[code]})` : code;
}

/** `status` answers at once. A change waits for the module. */
const STATUS_CALL_MS = 3_000;
const CHANGE_CALL_MS = 80_000;

export const control = (deps: LocalServiceDeps, operation: string, module?: string,
  service: LocalServiceName = module === 'remote' ? 'remote' : 'mesh'): Promise<LocalServiceStatus> =>
  callLocalSocket(localServicePaths(deps.env, deps.uid, service).controlSocket, deps.uid,
    { operation, ...(module === undefined ? {} : { message: { module } }) },
    { timeoutMs: operation === 'status' ? STATUS_CALL_MS : CHANGE_CALL_MS }) as Promise<LocalServiceStatus>;

/** Standby is healthy too: the same program already serves from outside this service. */
export const isUp = ({ state }: LocalModuleStatus): boolean => state === 'serving' || state === 'standby';

export const isOpening = ({ state }: LocalModuleStatus): boolean => state === 'starting' || state === 'restarting';

export const describeLoss = ({ at, messages }: PossibleLoss): string =>
  `${messages === null ? 'messages, number unknown,' : `${messages} message${messages === 1 ? '' : 's'}`} may have been lost at the last stop, ${at}`;

export function describe(status: LocalServiceStatus): string[] {
  const opening = Object.values(status.modules).some(isOpening);
  return [`service: running, pid ${status.pid}, since ${status.startedAt}`,
    ...Object.entries(status.modules).map(([name, { enabled, state, degraded, pid, failures, reason }]) =>
      `${name}: ${enabled ? 'enabled' : 'disabled'}, ${state}${degraded ? ', degraded' : ''}${pid ? `, pid ${pid}` : ''}`
      + `${failures ? `, failures ${failures}` : ''}${reason ? `, reason ${reason}` : ''}`),
    ...Object.entries(status.modules).flatMap(([name, { possibleLoss }]) => (possibleLoss ? [`${name}: ${describeLoss(possibleLoss)}`] : [])),
    ...(opening ? ['A module is not ready yet: run `cluster-mesh status` again in a moment.'] : [])];
}

const NOT_RETRIED: ReadonlySet<string> = new Set(
  ['local-path-unsafe', 'local-path-too-long', 'local-state-filesystem-unsupported', 'local-machine-id-missing',
    'module-settings-invalid', 'service-lock-not-recovered']);

export async function serve(deps: LocalServiceDeps, service: LocalServiceName = 'mesh'): Promise<number> {
  const { serveLocal } = await import('./service.js');
  try {
    await serveLocal({ env: deps.env, uid: deps.uid, service, stop: deps.stop(), onReady: () => deps.out(`sentropic-${service}: ready`) });
    return DONE;
  } catch (error) {
    const code = codeOf(error);
    deps.err(`sentropic-${service}: ${explain(error)}`);
    if (code === 'service-already-running' || code === 'local-socket-in-use') return ALREADY_RUNNING;
    // The unit file does not retry these: only the owner can repair them.
    return NOT_RETRIED.has(code) ? USAGE : FAILED;
  }
}

export async function changeModule(deps: LocalServiceDeps, operation: string, module: string): Promise<number> {
  let status: LocalServiceStatus;
  try {
    status = await control(deps, operation, module);
  } catch (error) {
    const stopped = error instanceof LocalCallError && !error.refused
      && (error.code === 'local-socket-missing' || error.code === 'local-socket-refused');
    if (!stopped || operation === 'restart') throw error;
    const { setModuleOffline } = await import('./service.js');
    await setModuleOffline(deps.env, deps.uid, module as LocalModuleName, operation === 'enable');
    deps.out(`${module}: ${operation}d, applied when the service starts`);
    return DONE;
  }
  for (const line of describe(status)) deps.out(line);
  if (operation === 'disable') return DONE;
  return isUp(status.modules[module as LocalModuleName]) ? DONE : FAILED;
}

async function runSystemctl(args: readonly string[]): Promise<number> {
  const { spawnSync } = await import('node:child_process');
  return spawnSync('systemctl', ['--user', ...args], { stdio: 'inherit' }).status === 0 ? DONE : FAILED;
}

/** `sentropic-remote`. Stopping it is a pause; removing it withdraws the switch and the shares first. */
export async function runRemoteService(word: string, deps: LocalServiceDeps): Promise<number> {
  if (word === 'run') return serve(deps, 'remote');
  const unit = 'sentropic-remote.service';
  const systemctl = deps.systemctl ?? runSystemctl;
  if (word === 'stop') return systemctl(['stop', unit]);
  await changeModule(deps, 'disable', 'remote');
  const file = join(deps.env.XDG_CONFIG_HOME || join(deps.env.HOME ?? homedir(), '.config'), 'systemd', 'user', unit);
  if (!existsSync(file)) return DONE;
  const ended = await systemctl(['disable', '--now', unit]);
  if (ended !== DONE) return ended;
  rmSync(file);
  return systemctl(['daemon-reload']);
}

/** The Remote service commands as the host routes them, with the CLI defaults. */
export async function runRemoteServiceCli(args: readonly string[], overrides: Partial<LocalServiceDeps> = {}): Promise<number> {
  const deps: LocalServiceDeps = { ...defaultLocalServiceDeps(), ...overrides };
  if (args.length === 1 && ['run', 'stop', 'uninstall'].includes(args[0]!)) {
    try {
      return await runRemoteService(args[0]!, deps);
    } catch (error) {
      deps.err(`Failed: ${explain(error, args[0])}`);
      return FAILED;
    }
  }
  deps.err(USAGE_TEXT);
  return USAGE;
}
