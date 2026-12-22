import { execFile } from 'node:child_process';
import { findProgram, type ExitDecision, type ModuleLaunch, type ModuleSpec }
  from './module-process.js';
import { LocalRefusal } from './server.js';

type Env = Readonly<Record<string, string | undefined>>;

const STATUS_TIMEOUT_MS = 10_000;

/**
 * One `h2a` command, from the first install on the PATH: the one the CLIs use.
 * `SENTROPIC_MESH_MESSAGING_NODE` chooses its Node: `path`, the default, as today, or `service`.
 */
function h2a(env: Env, args: readonly string[]): ModuleLaunch {
  const command = findProgram('h2a', env.PATH);
  if (!command) throw new LocalRefusal('messaging-not-installed');
  const node = env.SENTROPIC_MESH_MESSAGING_NODE ?? 'path';
  if (node !== 'path' && node !== 'service') throw new LocalRefusal('messaging-node-invalid');
  const childEnv: NodeJS.ProcessEnv = {
    NODE_OPTIONS: '--max-old-space-size=1024',
    H2A_CENTRAL_WATCHDOG_TIMEOUT_MS: '5000',
    H2A_CENTRAL_WATCHDOG_MAX_FAILURES: '6',
    ...env,
    H2A_MCP_CENTRAL: '1',
  };
  // The supervised central finds its own root. An inherited one could name another workspace.
  delete childEnv.H2A_ROOT;
  return node === 'service' ? { command: process.execPath, args: [command, ...args], env: childEnv }
    : { command, args, env: childEnv };
}

/** Reads `h2a central status --json`. Anything unclear means restart. */
export function centralDecision(output: string): ExitDecision {
  try {
    const status = JSON.parse(output) as { readonly paused?: unknown; readonly running?: unknown } | null;
    if (status?.paused === true) return 'paused';
    return status?.running === true ? 'standby' : 'restart';
  } catch {
    return 'restart';
  }
}

/**
 * The exit code of the central does not tell why it ended: it is 0 for a pause, but also when another
 * central is alive. So its own status is asked, 10 s at most. No answer means restart, after a wait.
 */
export function askCentral(env: Env, signal: AbortSignal): Promise<ExitDecision> {
  const { command, args, env: childEnv } = h2a(env, ['central', 'status', '--json']);
  return new Promise((resolve) => {
    const limit = new AbortController();
    const abort = (): void => limit.abort();
    const timer = setTimeout(abort, STATUS_TIMEOUT_MS);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    // The command exits 2 with a valid answer when it also reports a problem, so only the answer counts.
    execFile(command, args, { env: childEnv, encoding: 'utf8', maxBuffer: 1024 * 1024, killSignal: 'SIGKILL', signal: limit.signal },
      (_error, stdout) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(limit.signal.aborted ? 'restart' : centralDecision(stdout));
      });
  });
}

/** The existing h2a central, unchanged. Off by default. */
export function messagingModule(env: Env, ask: typeof askCentral = askCentral): ModuleSpec {
  return {
    name: 'messaging',
    // It gives no ready signal. When another central is alive, it ends within a few seconds.
    serving: 10_000,
    stopGraceMs: 10_000,
    launch: () => h2a(env, ['mcp-central-serve', '--supervised']),
    afterExit: async (signal) => ask(env, signal),
  };
}
