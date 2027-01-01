#!/usr/bin/env node
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callLocalSocket, LocalCallError } from './client.js';
import type { LocalModuleName, LocalModuleStatus } from './module-process.js';
import type { LocalServiceStatus, PossibleLoss } from './service.js';
import { assertPrivateDirectory, assertSocketPathLength, localServicePaths, type LocalServiceName } from './paths.js';
import { ALREADY_RUNNING, DONE, FAILED, USAGE, USAGE_TEXT, codeOf, defaultLocalServiceDeps, explain, stopOnSignal } from './service-commands.js';
import type { LocalCliDeps } from './service-commands.js';
export type { LocalCliDeps };

// Only light imports above: hooks go through this file at every turn of a CLI.

/** `status` answers at once. A change waits for the module. */
const STATUS_CALL_MS = 3_000;
const CHANGE_CALL_MS = 80_000;
/** The memory commands belong to the memory module, so they are loaded only when asked for. */
async function runMemory(argv: readonly string[], deps: LocalCliDeps): Promise<number> {
  // First and alone: a hook runs at every turn, and the other commands are slower to load.
  if (argv[0] === 'hook') return (await import('../../memory-host/hook/main.js')).runMemoryHook(argv.slice(1));
  const [{ MEMORY_COMMANDS, recall, runMemoryCommand }, { createAttachCommands }] = await Promise.all([
    import('../../memory-host/cli.js'), import('../../memory-host/attach/index.js')]);
  const { memoryStateDir, memorySocket, controlSocket } = localServicePaths(deps.env, deps.uid);
  return runMemoryCommand(argv, {
    stateDir: memoryStateDir, out: deps.out, err: deps.err,
    callService: (request) => callLocalSocket(memorySocket, deps.uid, request, { timeoutMs: 5_000 }),
    moduleState: async () => {
      const { modules: { memory } } = await callLocalSocket(controlSocket, deps.uid, { operation: 'status' }, { timeoutMs: 1_000 }) as LocalServiceStatus;
      return memory.degraded && memory.state !== 'serving' ? 'degraded' : memory.state;
    },
  }, { ...MEMORY_COMMANDS, recall, ...createAttachCommands({ home: deps.env.HOME ?? homedir(), env: deps.env }) });
}

/** The follow command belongs to the pages-follow folder, so it is loaded only when asked for. */
async function runPagesFollow(argv: readonly string[], deps: LocalCliDeps): Promise<number> {
  const { runPagesFollowCommand } = await import('../pages-follow/command.js');
  return runPagesFollowCommand(argv, deps);
}

/** The portfolio commands need no service, and they are loaded only when asked for. */
async function runPortfolio(argv: readonly string[], { env, out, err }: LocalCliDeps): Promise<number> {
  const { runPortfolioCommand } = await import('../portfolio/index.js');
  return runPortfolioCommand(argv, { env, out, err });
}

const control = (deps: LocalCliDeps, operation: string, module?: string,
  service: LocalServiceName = module === 'remote' ? 'remote' : 'mesh'): Promise<LocalServiceStatus> =>
  callLocalSocket(localServicePaths(deps.env, deps.uid, service).controlSocket, deps.uid,
    { operation, ...(module === undefined ? {} : { message: { module } }) },
    { timeoutMs: operation === 'status' ? STATUS_CALL_MS : CHANGE_CALL_MS }) as Promise<LocalServiceStatus>;

/** Standby is healthy too: the same program already serves from outside this service. */
const isUp = ({ state }: LocalModuleStatus): boolean => state === 'serving' || state === 'standby';

const isOpening = ({ state }: LocalModuleStatus): boolean => state === 'starting' || state === 'restarting';

const describeLoss = ({ at, messages }: PossibleLoss): string =>
  `${messages === null ? 'messages, number unknown,' : `${messages} message${messages === 1 ? '' : 's'}`} may have been lost at the last stop, ${at}`;

function describe(status: LocalServiceStatus): string[] {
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

async function serve(deps: LocalCliDeps, service: LocalServiceName = 'mesh'): Promise<number> {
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

async function changeModule(deps: LocalCliDeps, operation: string, module: string): Promise<number> {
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
async function runRemoteService(word: string, deps: LocalCliDeps): Promise<number> {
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

async function doctor(deps: LocalCliDeps): Promise<number> {
  const paths = localServicePaths(deps.env, deps.uid);
  let healthy = true;
  const check = async (name: string, action: () => unknown): Promise<unknown> => {
    try {
      const value = await action();
      deps.out(`ok    ${name}`);
      return value;
    } catch (error) {
      healthy = false;
      deps.out(`error ${name}: ${explain(error)}`);
      return undefined;
    }
  };
  await check('state folder', async () => {
    assertPrivateDirectory(paths.stateDir, deps.uid);
    (await import('./service.js')).assertRecoverable(paths.stateDir);
  });
  await check('runtime folder', () => {
    assertSocketPathLength(paths.controlSocket);
    assertPrivateDirectory(paths.runtimeDir, deps.uid);
  });
  const status = await check('service', () => control(deps, 'status')) as LocalServiceStatus | undefined;
  for (const [name, module] of Object.entries(status?.modules ?? {})) {
    if (!module.enabled) deps.out(`off   ${name}`);
    else if (isOpening(module)) {
      healthy = false;
      deps.out(`wait  ${name}: ${module.state}${module.reason ? `, reason ${module.reason}` : ''}`);
    } else await check(name, () => { if (!isUp(module)) throw new LocalCallError(module.reason ?? module.state); });
    if (module.degraded) deps.out(`warn  ${name}: degraded, failures ${module.failures}`);
    if (module.possibleLoss) deps.out(`warn  ${name}: ${describeLoss(module.possibleLoss)}`);
  }
  if (status?.modules.memory.enabled) {
    await check('memory socket', () => callLocalSocket(paths.memorySocket, deps.uid, { operation: 'status' }, { timeoutMs: 5_000 }));
  }
  return healthy ? DONE : FAILED;
}

export async function runLocalCli(argv: readonly string[], overrides: Partial<LocalCliDeps> = {}): Promise<number> {
  const deps: LocalCliDeps = {
    ...defaultLocalServiceDeps(), memory: runMemory, pagesFollow: runPagesFollow, ...overrides,
  };
  const [command, ...args] = argv;
  try {
    if (command === 'memory') return await deps.memory(args, deps);
    if (command === 'pages' && args[0] === 'follow') return await deps.pagesFollow(args.slice(1), deps);
    if (command === 'portfolio') return await runPortfolio(args, deps);
    if (command === 'accounts' && deps.accounts) return await deps.accounts(args, deps);
    if (command === 'serve' && args.length === 0) return await serve(deps);
    if (command === 'remote' && args.length === 1 && ['run', 'stop', 'uninstall'].includes(args[0]!)) {
      return await runRemoteService(args[0]!, deps);
    }
    if (command === 'doctor' && args.length === 0) return await doctor(deps);
    if (command === 'status' && ['', '--json', 'remote', 'remote --json'].includes(args.join(' '))) {
      const status = await control(deps, 'status', undefined, args[0] === 'remote' ? 'remote' : 'mesh');
      for (const line of args.includes('--json') ? [JSON.stringify(status)] : describe(status)) deps.out(line);
      return DONE;
    }
    if ((command === 'enable' || command === 'disable' || command === 'restart') && args.length === 1
      && (args[0] === 'memory' || args[0] === 'messaging' || (args[0] === 'remote' && command !== 'enable'))) {
      return await changeModule(deps, command, args[0]);
    }
  } catch (error) {
    deps.err(`Failed: ${explain(error, args[0])}`);
    return FAILED;
  }
  deps.err(USAGE_TEXT);
  return USAGE;
}

// The installed command is a symbolic link, so its real path is compared, not its name.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runLocalCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
