import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { isLocalCode } from './frame.js';
import { LocalRefusal } from './server.js';

export type LocalModuleName = 'memory' | 'messaging';
/**
 * off: not started. starting: alive, not proven yet. restarting: waits before the next try.
 * paused: its operator stopped it. standby: the same program already runs outside this service.
 */
export type LocalModuleState = 'off' | 'starting' | 'serving' | 'restarting' | 'paused' | 'standby';
/** What to do once the process has ended. */
export type ExitDecision = 'restart' | 'paused' | 'standby';

export interface ModuleLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface ModuleSpec {
  readonly name: LocalModuleName;
  /** Throws a `LocalRefusal` when the program is not installed. */
  readonly launch: () => ModuleLaunch;
  /** `signal`: the module calls `runLocalModule`. A number: it is serving after so many ms alive. */
  readonly serving: 'signal' | number;
  readonly stopGraceMs: number;
  /** Absent: always restart. A rejection means restart too. */
  readonly afterExit?: (signal: AbortSignal) => Promise<ExitDecision>;
}

export interface LocalModuleStatus {
  readonly state: LocalModuleState;
  /** Five failures or more in a row. The module is still tried again, and `state` still tells where it is. */
  readonly degraded: boolean;
  readonly pid: number | undefined;
  /** Failures in a row, without a stable minute between them. */
  readonly failures: number;
  /** Why the last process ended. */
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
/** Time that a module has to stop, before a SIGKILL. */
export const STOP_GRACE_MS = 10_000;
/** A module that cannot close ends itself just before that. */
const CLOSE_LIMIT_MS = STOP_GRACE_MS - 1_000;
const STABLE_MS = 60_000;
const DEGRADED_FAILURES = 5;
const LONGEST_WAIT_MS = 60_000;
const STANDBY_RETRY_MS = 15_000;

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
  private launchedAt = 0;
  private failures = 0;
  private timer: NodeJS.Timeout | undefined;
  private asking: AbortController | undefined;
  private stopping = false;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly spec: ModuleSpec, private readonly spawnChild: SpawnModule = spawnModule) {}

  status(): LocalModuleStatus {
    this.forgetOldFailures();
    return {
      state: this.state, degraded: this.failures >= DEGRADED_FAILURES,
      pid: this.child?.pid, failures: this.failures, reason: this.reason,
    };
  }

  /** Does nothing when the module is alive or about to be tried again. */
  start(): void {
    if (this.state !== 'off' && this.state !== 'paused') return;
    this.failures = 0;
    this.stopping = false;
    this.launch();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.asking?.abort();
    this.asking = undefined;
    clearTimeout(this.timer);
    const child = this.child;
    if (child) {
      await new Promise<void>((resolve) => {
        // Only this process gets a signal, never its group: a CLI session it launched lives on.
        const kill = setTimeout(() => child.kill('SIGKILL'), this.spec.stopGraceMs);
        child.once('exit', () => { clearTimeout(kill); resolve(); });
        child.kill('SIGTERM');
      });
    }
    this.failures = 0;
    this.move('off', undefined);
  }

  /** Waits for the outcome of the current try, `timeoutMs` at most. */
  async settled(timeoutMs: number): Promise<LocalModuleStatus> {
    const deadline = Date.now() + timeoutMs;
    while ((this.state === 'starting' || this.asking) && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const wake = (): void => { clearTimeout(timer); this.waiting.delete(wake); resolve(); };
        const timer = setTimeout(wake, deadline - Date.now());
        this.waiting.add(wake);
      });
    }
    return this.status();
  }

  private move(state: LocalModuleState, reason = this.reason): void {
    this.state = state;
    this.reason = state === 'off' ? undefined : reason;
    for (const wake of [...this.waiting]) wake();
  }

  private forgetOldFailures(): void {
    if (this.child && Date.now() - this.launchedAt >= STABLE_MS) this.failures = 0;
  }

  private launch(): void {
    const { serving } = this.spec;
    // A try from standby stays in standby until it proves itself: the other program usually still runs.
    if (this.state !== 'standby') this.move('starting');
    let child: ModuleChild;
    try {
      child = this.spawnChild(this.spec.launch(), serving === 'signal');
      child.on('error', () => {});
      if (child.pid === undefined) throw new LocalRefusal('module-not-launched');
    } catch (error) {
      this.failed(error instanceof LocalRefusal ? error.code : 'module-not-launched');
      return;
    }
    this.child = child;
    this.launchedAt = Date.now();
    if (serving === 'signal') {
      child.on('message', (message) => {
        if (message === LOCAL_MODULE_READY && this.child === child) this.move('serving');
      });
    } else {
      this.timer = setTimeout(() => this.move('serving'), serving);
    }
    child.once('exit', (code, signal) => { void this.ended(signal ? `signal-${signal}` : `exit-${code}`); });
  }

  private async ended(reason: string): Promise<void> {
    this.forgetOldFailures();
    this.child = undefined;
    clearTimeout(this.timer);
    if (this.stopping) return;
    let decision: ExitDecision = 'restart';
    if (this.spec.afterExit) {
      const asking = this.asking = new AbortController();
      if (this.state === 'serving') this.move('restarting', reason);
      decision = await this.spec.afterExit(asking.signal).catch(() => 'restart' as const);
      if (this.asking !== asking) return;
      this.asking = undefined;
    }
    if (decision === 'restart') {
      this.failed(reason);
      return;
    }
    this.failures = 0;
    if (decision === 'standby') this.timer = setTimeout(() => this.launch(), STANDBY_RETRY_MS);
    this.move(decision, reason);
  }

  /** Never gives up: 1 s, then twice the last wait, 60 s at most. */
  private failed(reason: string): void {
    this.failures += 1;
    this.timer = setTimeout(() => this.launch(), Math.min(1_000 * 2 ** (this.failures - 1), LONGEST_WAIT_MS));
    this.move('restarting', reason);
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
 * The module closes on SIGTERM, and also when the service disappears: no orphan keeps the store. It has
 * 9 s for that, even when `start` never ends.
 */
export async function runLocalModule(start: () => Promise<{ close(): Promise<void> }>,
  host: LocalModuleHost = process as LocalModuleHost): Promise<void> {
  let running: { close(): Promise<void> } | undefined;
  let stopped = false;
  let closing = false;
  let limit: NodeJS.Timeout | undefined;
  const close = (): void => {
    if (!running || closing) return;
    closing = true;
    running.close().then(() => { clearTimeout(limit); host.exit(0); }, () => host.exit(1));
  };
  const stop = (): void => {
    limit ??= setTimeout(() => host.exit(1), CLOSE_LIMIT_MS);
    stopped = true;
    close();
  };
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
