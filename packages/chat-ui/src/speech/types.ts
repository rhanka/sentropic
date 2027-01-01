/** One sentence and its language. */
export interface Line { readonly text: string; readonly lang: string }

/** What makes the sound. The host provides it; this package never names an engine. */
export interface Voice {
  /** In a tap, call it before anything asynchronous: a phone refuses the first sound otherwise. */
  readonly say: (line: Line, tell: (event: 'started' | 'done' | 'missing' | 'refused') => void, tap: boolean, first?: boolean) => void;
  readonly stop: () => void;
  readonly close: () => void;
}

export interface Message {
  readonly id: string;
  /** Absent: not an answer of the agent. */
  readonly answer?: 'writing' | 'done' | 'failed';
  /** What hands-free reads of it. */
  readonly lines?: () => readonly Line[];
}

export interface Reading {
  /** The answer that is read. Empty for a sentence of the page itself. */
  readonly reading?: string;
  /** A part was left out: no voice speaks its language. */
  readonly missing: boolean;
  readonly handsFree?: boolean;
}

export interface ReaderHost {
  readonly window: Window;
  readonly voice: Voice | undefined;
  /** The two sentences of the page itself. */
  phrase(what: 'hands-free' | 'waiting'): Line;
  /** The request that waits for the person now. */
  waiting(): string | undefined;
  changed(now: Reading): void;
}
