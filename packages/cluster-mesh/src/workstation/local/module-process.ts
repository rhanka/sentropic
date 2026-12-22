import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { isLocalCode } from './frame.js';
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

export interface ModuleLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface ModuleSpec {
  readonly name: LocalModuleName;
  /** Throws a `LocalRefusal` when the program is not installed. */
  readonly launch: () => ModuleLaunch;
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

/** What this class needs from a child process. */
export interface ModuleChild {
  readonly pid?: number | undefined;
  kill(signal: 'SIGTERM' | 'SIGKILL'): unknown;
  on(event: 'message' | 'error', listener: (value: unknown) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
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

/** The first program of that name on the PATH. */
export function findProgram(name: string, path: string | undefined): string | undefined {
  for (const folder of (path ?? '').split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    const candidate = join(folder, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/**
 * The same command, ended by the kernel when the service dies, even from a `kill -9`. Otherwise a
 * survivor would keep the lock of the journal. The children of the command do not inherit this.
 */
export function endingWithService({ command, args, env }: ModuleLaunch): ModuleLaunch {
  const setpriv = findProgram('setpriv', env.PATH);
  if (!setpriv) throw new LocalRefusal('setpriv-not-installed');
  return { command: setpriv, args: ['--pdeathsig', 'TERM', '--', command, ...args], env };
}

/**
 * Own process group, so a Ctrl-C on the service reaches no module directly. Output goes straight to
 * the journal: a pipe held by the service would break the CLI sessions that outlive it.
 */
function spawnModule(launch: ModuleLaunch, withSignal: boolean): ModuleChild {
  const { command, args, env } = endingWithService(launch);
  return spawn(command, args, {
    env, detached: true, stdio: ['ignore', 'inherit', 'inherit', ...(withSignal ? ['ipc' as const] : [])],
  });
}

export type SpawnModule = (launch: ModuleLaunch, withSignal: boolean) => ModuleChild;

/** Owns one child process. It never touches another module, nor a process that the child started. */
export class ModuleProcess {
  private state: LocalModuleState = 'off';
  private reason: string | undefined;
  private child: ModuleChild | undefined;
  private timer: NodeJS.Timeout | undefined;
  private restartTimes: number[] = [];
  private stopping = false;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly spec: ModuleSpec, private readonly options: { readonly restartDelaysMs?: readonly number[] } = {}) {}

  status(): LocalModuleStatus {
    return { state: this.state, pid: this.child?.pid, restarts: this.recentRestarts().length, reason: this.reason };
  }

  /** Does nothing when the module is already alive or about to be restarted. */
  async start(): Promise<void> {
    if (this.child || this.timer) return;
    this.restartTimes = [];
    this.stopping = false;
    this.launch();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    const child = this.child;
    if (child) {
      await new Promise<void>((resolve) => {
        // Only this process gets a signal, never its group: a CLI session it launched lives on.
        const kill = setTimeout(() => child.kill('SIGKILL'), this.spec.stopGraceMs);
        child.once('exit', () => { clearTimeout(kill); resolve(); });
        child.kill('SIGTERM');
      });
    }
    this.move('off', undefined);
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** Waits until the module runs or gives up, `timeoutMs` at most. */
  async settled(timeoutMs: number): Promise<LocalModuleStatus> {
    const deadline = Date.now() + timeoutMs;
    while ((this.state === 'starting' || this.state === 'restarting') && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const wake = (): void => { clearTimeout(timer); this.waiting.delete(wake); resolve(); };
        const timer = setTimeout(wake, deadline - Date.now());
        this.waiting.add(wake);
      });
    }
    return this.status();
  }

  private move(state: LocalModuleState, reason: string | undefined): void {
    this.state = state;
    this.reason = reason;
    for (const wake of [...this.waiting]) wake();
  }

  private recentRestarts(): number[] {
    const oldest = Date.now() - RESTART_WINDOW_MS;
    return this.restartTimes = this.restartTimes.filter((time) => time > oldest);
  }

  private launch(): void {
    this.timer = undefined;
    let child: ModuleChild;
    try {
      child = spawnModule(this.spec.launch(), this.spec.signalsReady);
    } catch (error) {
      this.move('stopped', error instanceof LocalRefusal ? error.code : 'module-not-launched');
      return;
    }
    if (child.pid === undefined) {
      child.on('error', () => {});
      this.move('stopped', 'module-not-launched');
      return;
    }
    this.child = child;
    child.on('error', () => {});
    child.on('message', (message) => {
      if (message === LOCAL_MODULE_READY && this.child === child) this.move('running', this.reason);
    });
    child.once('exit', (code, signal) => this.ended(code, signal));
    this.move(this.spec.signalsReady ? 'starting' : 'running', this.reason);
  }

  private ended(code: number | null, signal: string | null): void {
    this.child = undefined;
    if (this.stopping) return;
    const decision = this.spec.onExit(code);
    if (decision.action !== 'restart') {
      this.move(decision.action, decision.reason);
      return;
    }
    const count = this.recentRestarts().length;
    if (count >= RESTART_LIMIT) {
      this.move('failed', 'restart-limit');
      return;
    }
    this.restartTimes.push(Date.now());
    const delays = this.options.restartDelaysMs ?? RESTART_DELAYS_MS;
    this.timer = setTimeout(() => this.launch(), delays[Math.min(count, delays.length - 1)]);
    this.move('restarting', signal ? `signal-${signal}` : `exit-${code}`);
  }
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
    // A message may quote private data, so only a stable code is printed.
    const code = (error as { readonly code?: unknown } | null)?.code;
    process.stderr.write(`module start failed: ${isLocalCode(code) ? code : 'internal-error'}\n`);
    host.exit(1);
    return;
  }
  if (stopped) close();
  else host.send?.(LOCAL_MODULE_READY);
}
