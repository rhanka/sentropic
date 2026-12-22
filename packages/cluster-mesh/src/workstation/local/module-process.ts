import { LocalRefusal } from './server.js';

export type LocalModuleName = 'memory' | 'messaging';
/**
 * off: not started. starting: alive, not ready yet. paused: ended by its operator.
 * stopped: a restart would not help. failed: too many restarts.
 */
export type LocalModuleState = 'off' | 'starting' | 'running' | 'restarting' | 'paused' | 'stopped' | 'failed';

export type ExitDecision =
  | { readonly action: 'restart' }
  | { readonly action: 'paused' | 'stopped'; readonly reason: string };

export interface ModuleSpec {
  readonly name: LocalModuleName;
  /** Throws a `LocalRefusal` when the program is not installed. */
  readonly launch: () => {
    readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv;
  };
  /** True when the module calls `runLocalModule`: it is running only once it says so. */
  readonly signalsReady: boolean;
  readonly stopGraceMs: number;
  readonly onExit: (code: number | null) => ExitDecision;
}

export interface LocalModuleStatus {
  readonly state: LocalModuleState;
  readonly pid: number | undefined;
  /** Restarts after a failure in the last 60 seconds. */
  readonly restarts: number;
  readonly reason: string | undefined;
}

export const LOCAL_MODULE_READY = 'sentropic.local-module/ready';
const RESTART_WINDOW_MS = 60_000;
const RESTART_LIMIT = 5;
/** The first restart is immediate, so that a caller that retries for 500 ms can bridge it. */
const RESTART_DELAYS_MS = [0, 250, 1_000, 2_000, 4_000];

/** Exits 2 and 3 mean a wrong setup or an unusable disk: trying again would not help. */
export function stopOnPermanentExit(code: number | null): ExitDecision {
  return code === 2 || code === 3 ? { action: 'stopped', reason: `exit-${code}` } : { action: 'restart' };
}

/** What `runLocalModule` needs from `process`. */
export interface LocalModuleHost {
  once(event: 'SIGTERM' | 'SIGINT' | 'disconnect', listener: () => void): unknown;
  send?: (message: string) => unknown;
  exit(code: number): unknown;
}

/**
 * Module side of the contract. `start` must resolve only when the module can serve calls.
 * The module closes on SIGTERM, and also when the service disappears: no orphan keeps the store.
 */
export async function runLocalModule(start: () => Promise<{ close(): Promise<void> }>,
  host: LocalModuleHost = process as LocalModuleHost): Promise<void> {
  let running: { close(): Promise<void> } | undefined;
  let stopped = false;
  let closing = false;
  const close = (): void => {
    if (!running || closing) return;
    closing = true;
    setTimeout(() => host.exit(1), 5_000).unref();
    running.close().then(() => host.exit(0), () => host.exit(1));
  };
  const stop = (): void => { stopped = true; close(); };
  for (const event of ['SIGTERM', 'SIGINT', 'disconnect'] as const) host.once(event, stop);
  try {
    running = await start();
  } catch (error) {
    // The message may quote private data, so only a stable code is printed.
    process.stderr.write(`module start failed: ${error instanceof LocalRefusal ? error.code : 'internal-error'}\n`);
    host.exit(error instanceof LocalRefusal ? 2 : 1);
    return;
  }
  if (stopped) close();
  else host.send?.(LOCAL_MODULE_READY);
}
