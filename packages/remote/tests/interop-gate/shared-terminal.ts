// The native terminal below the published h2a client: it keeps everything written
// to it, holds one controller lease as the native host does, and answers each line.
import { randomUUID } from 'node:crypto';

interface Lease { readonly id: string; readonly generation: string; readonly incarnation: string; readonly epoch: number }

export class SharedTerminal {
  /** Every write h2a attempted, in order, whether or not it held the lease. */
  readonly writes: string[] = [];
  /** How many times h2a asked for the lease. */
  acquired = 0;
  readonly #chunks: { readonly seq: number; readonly data: string }[] = [];
  readonly #identity = { id: 'gate-terminal', generation: randomUUID(), incarnation: randomUUID() };
  readonly #socketPath: string;
  #epoch = 0;
  #held = false;
  #line = '';

  constructor(socketPath: string) { this.#socketPath = socketPath; }

  get held(): boolean { return this.#held; }

  state() {
    return {
      ...this.#identity, socketPath: this.#socketPath, status: 'running', cols: 80, rows: 24,
      holderKind: this.#held ? 'remote' : 'none', controllerEpoch: this.#epoch, latestSeq: this.#chunks.length,
      exit: null, stopSignal: null, controlled: this.#held,
    };
  }

  /** The connection h2a reads the output from. */
  observer() {
    return {
      attachObserver: async () => ({ ...this.state(), role: 'observer' }),
      state: async () => this.state(),
      readOutput: async (_id: string, afterSeq: number) => ({
        ...this.state(), chunks: this.#chunks.filter(({ seq }) => seq > afterSeq), gap: null,
      }),
      close() {},
    };
  }

  /** The connection h2a controls the terminal through; closing it ends the lease. */
  controller() {
    return {
      acquire: async () => {
        this.acquired += 1;
        if (this.#held) return { granted: false, reason: 'held' };
        this.#held = true;
        return { granted: true, lease: { ...this.#identity, epoch: ++this.#epoch } };
      },
      write: async (lease: Lease, data: string) => {
        this.writes.push(data);
        if (!this.#held || lease.epoch !== this.#epoch) throw new Error('write without the lease');
        this.#read(data);
      },
      resize: async () => {},
      release: async () => { this.#held = false; },
      state: async () => this.state(),
      stopIfIncarnation: async () => { throw new Error('the gate never stops the terminal'); },
      close: () => { this.#held = false; },
    };
  }

  #read(data: string): void {
    const lines = (this.#line + data).split('\r');
    this.#line = lines.pop()!;
    for (const line of lines) this.#chunks.push({ seq: this.#chunks.length + 1, data: `\r\nheard: ${line}\r\n` });
  }
}
