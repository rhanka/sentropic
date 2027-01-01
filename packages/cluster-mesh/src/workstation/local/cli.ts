#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { callLocalSocket, LocalCallError } from './client.js';
import type { LocalServiceStatus } from './service.js';
import { assertPrivateDirectory, assertSocketPathLength, localServicePaths } from './paths.js';
import { DONE, FAILED, USAGE, USAGE_TEXT, changeModule, control, defaultLocalServiceDeps, describe, describeLoss, explain, isOpening, isUp, runRemoteService, serve } from './service-commands.js';
import type { LocalCliDeps } from './service-commands.js';
export type { LocalCliDeps };

// Only light imports above: hooks go through this file at every turn of a CLI.

/** Links the workstation to a Remote site. Loaded only when asked for: the sign-in and the ceremony are not needed otherwise. */
async function runEnroll(argv: readonly string[], deps: LocalCliDeps): Promise<number> {
  const { runClusterEnroll } = await import('../cluster-enroll/command.js');
  return await runClusterEnroll(argv, deps);
}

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
    if (command === 'cluster' && args[0] === 'enroll') {
      return await runEnroll(args.slice(1), deps);
    }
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
