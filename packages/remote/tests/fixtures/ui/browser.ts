import { Window } from 'happy-dom';
import type { BrowserFrame, BrowserRecord } from '../../../src/broker/protocol.ts';
import type { CatalogueRow } from '../../../src/catalogue/read-model.ts';
import type { BrowserHandlers, BrowserTransport } from '../../../src/ui/catalogue/transport.ts';
import type { TerminalCallbacks, TerminalSurface } from '../../../src/ui/terminal/xterm.ts';

export const mobileViewport = { width: 390, height: 844 };

type WithoutEnvelope<T> = T extends unknown ? Omit<T, 'v' | 's'> : never;

class SocketFixture implements BrowserTransport {
  readonly sent: BrowserRecord[] = [];
  closed = false;
  #sequence = 0;
  readonly handlers: BrowserHandlers;

  constructor(handlers: BrowserHandlers) {
    this.handlers = handlers;
  }

  send(record: BrowserRecord) { this.sent.push(record); return true; }
  close() { this.closed = true; }
  ready() { this.handlers.open(); }
  emit(data: WithoutEnvelope<BrowserFrame>) {
    const frame = { ...data, v: 1, s: ++this.#sequence } as BrowserFrame;
    this.handlers.frame(frame, Buffer.byteLength(JSON.stringify(frame)));
  }
}

export function browserFixture() {
  const window = new Window({ url: 'https://remote.example/', ...mobileViewport });
  const root = window.document.createElement('main');
  window.document.body.append(root);
  const sockets: SocketFixture[] = [];
  const surfaces: (TerminalSurface & { chunks: Uint8Array[]; disposed: boolean; callbacks: TerminalCallbacks })[] = [];
  return {
    window, root: root as unknown as HTMLElement,
    connect(handlers: BrowserHandlers) {
      const socket = new SocketFixture(handlers);
      sockets.push(socket);
      return socket;
    },
    sockets, surfaces,
    terminal(host: HTMLElement, callbacks: TerminalCallbacks) {
      const surface = {
        callbacks, cols: 42, rows: 18, chunks: [] as Uint8Array[], disposed: false,
        write(bytes: Uint8Array, _reply: ((data: string) => void) | undefined, done: () => void) {
          this.chunks.push(bytes);
          done();
        },
        reset() { this.chunks.length = 0; },
        setInputEnabled() {},
        focus() {},
        dispose() { this.disposed = true; this.reset(); host.replaceChildren(); },
      };
      surfaces.push(surface);
      return surface;
    },
  };
}

export function button(root: HTMLElement, label: string): HTMLButtonElement {
  const element = [...root.querySelectorAll('button')].find((item) => item.textContent === label);
  if (!element) throw new Error('Missing button ' + label);
  return element;
}

export const work: CatalogueRow = { sid: 'session-1', name: 'Build review', operable: true, workStatus: 'working', cliHost: 'Codex' };

export function snapshotPart(catSeq: number, nodeId: string, snapId: string, rows: CatalogueRow[]) {
  return { t: 'cat.snapshot.part', ch: 1, catSeq, nodeId, snapId, part: 0, rows } as const;
}

export function snapshotEnd(catSeq: number, nodeId: string, snapId: string, truncatedRows = 0) {
  return { t: 'cat.snapshot.end', ch: 1, catSeq, nodeId, snapId, partCount: 1, totalRows: 1, truncatedRows } as const;
}

export const address = { ch: 2, sid: work.sid, incarnation: 'fixture-instance', generation: 3 };
export const opened = {
  ...address, t: 'term.opened', status: 'live', latestSeq: 1, gap: false, modePrefix: '',
  controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
} as const;

export const ansiOutput = '\x1b[2J\x1b[1;1H\x1b[1;38;2;240;160;20mBUILD\x1b[0m\r\n✅ ready\r\n\x1b[?25l';
export const hostileOutput = '\x1b]52;c;Y2xpcGJvYXJk\x07\x1b]52;c;?\x1b\\\x1b[6n\x1b[>c\x1b]11;?\x07';
