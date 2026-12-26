/** What a thread receives as `workerData`. Its settings arrive as its own `process.env`. */
export interface ThreadData {
  /** Directory of the installed product. */
  readonly root: string;
  /** Port to listen on, for a product that lets the host choose. */
  readonly port?: number;
}

export type ToThread = { readonly type: 'stop' };

/** Where the supervisor checks a function, on the loopback address. */
export interface CheckTarget {
  readonly port: number;
  /** Host header, for a product that answers only on its own site name. */
  readonly host?: string;
}

/** `unavailable`: the thread answers, but the function says it cannot serve (PostgreSQL down, for example). */
export type FunctionState =
  | 'starting' | 'serving' | 'unavailable' | 'locked' | 'refused' | 'restarting' | 'superseded' | 'stopped';

export interface CheckResult {
  readonly state: 'serving' | 'unavailable' | 'locked';
  /** The function's own readiness: Remote stays reachable while locked, for its recovery page. */
  readonly ready: boolean;
}

interface FunctionOptions {
  readonly name: string;
  readonly entry: URL;
  readonly env: Readonly<Record<string, string>>;
  readonly memoryMb: number;
  /** The supervisor ends the function above this heap (thread) or RSS (process) reading. */
  readonly memoryCutMb: number;
  readonly stopGraceMs: number;
  /** `undefined` means that nothing answered. A refusal is still an answer. */
  readonly check: (target: CheckTarget) => Promise<CheckResult | undefined>;
}

export type ProcessFunction = FunctionOptions & { readonly kind: 'process'; readonly data?: never };
export type ThreadFunction = FunctionOptions & { readonly kind?: 'thread'; readonly data: ThreadData };
export type FunctionSpec = ProcessFunction | ThreadFunction;

/** `failure`: the function ended by itself. In the other cases the supervisor ended it. */
export type RestartCause = 'failure' | 'memory' | 'silence' | 'start';

export interface FunctionStatus {
  readonly state: FunctionState;
  readonly ready: boolean;
  readonly restarts: number;
  /** Why the function was last started again. Absent while it never was. */
  readonly lastRestart?: RestartCause;
  /** UTC timestamp of the next attempt after repeated Games failures. */
  readonly nextRetryAt?: string;
  readonly rss?: MemoryStatus;
}

/** Last reading and peak since the joint program started, in MiB. */
export interface MemoryStatus {
  readonly usedMb: number;
  readonly peakMb: number;
  /** Above this, the supervisor ends the function. */
  readonly cutMb: number;
}

export type HeapStatus = MemoryStatus;

/** An entry that dies says nothing more: the supervisor sees its exit. */
export type FromThread =
  | { readonly type: 'listening'; readonly target: CheckTarget }
  /** The product refuses its configuration. `reason` never holds a value. */
  | { readonly type: 'refused'; readonly reason?: string }
  /** Another instance took over: this one must stay stopped. */
  | { readonly type: 'superseded' };
