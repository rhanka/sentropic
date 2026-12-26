// Records every trunk record between the published h2a client and the broker.
// Observe at the WebSocket boundary without rewriting records in either direction.
import { strict as assert } from 'node:assert';
import { encodeRecord, FrameDecoder, TRUNK_RECORD_MAX_BYTES } from '../../src/server/jcs-wire.ts';

export type WireRecord = Record<string, unknown>;
export interface WireEvent { readonly at: number; readonly from: 'broker' | 'h2a'; readonly record: WireRecord }

export class WireTap {
  readonly events: WireEvent[] = [];
  closeCode: number | undefined;
  #deliver: ((event: { readonly data: Uint8Array }) => void) | undefined;
  #socket: WebSocket | undefined;

  /** Cuts the current link under both peers: each sees its socket close. */
  cut(): void { this.#socket?.close(); }

  /** The records one peer sent on the link of the given dial, counted from 0. */
  onLink(index: number, from: WireEvent['from']): WireRecord[] {
    let link = -1;
    const records: WireRecord[] = [];
    for (const event of this.events) {
      if (event.from === 'broker' && event.record.t === 'hello') link += 1;
      if (link === index && event.from === from) records.push(event.record);
    }
    return records;
  }

  last(from: WireEvent['from'], t?: string): WireRecord | undefined {
    return this.events.findLast((event) => event.from === from && (t === undefined || event.record.t === t))?.record;
  }

  count(from: WireEvent['from'], t: string): number {
    return this.events.filter((event) => event.from === from && event.record.t === t).length;
  }

  /** Hands h2a a record the broker did not send, next in its sequence. */
  inject(record: WireRecord): void {
    const next = { v: 1, ch: 0, ...record, s: (this.last('broker')!.s as number) + 1 };
    this.events.push({ at: Date.now(), from: 'broker', record: next });
    this.#deliver!({ data: Uint8Array.from(encodeRecord(next, TRUNK_RECORD_MAX_BYTES)) });
  }

  /** The `createSocket` of `createWebSocketTrunkConnector`. */
  readonly createSocket = (url: string) => {
    const socket = new WebSocket(url);
    this.#socket = socket;
    const decoders = { broker: new FrameDecoder(), h2a: new FrameDecoder() };
    const listeners = new Map<unknown, (event: never) => void>();
    this.closeCode = undefined;
    socket.addEventListener('close', (event) => { this.closeCode = event.code; });

    const pass = (from: WireEvent['from'], bytes: Uint8Array): Uint8Array => {
      const records = decoders[from].push(bytes);
      assert.equal(records.length, 1, 'each frame carries one record');
      this.events.push({ at: Date.now(), from, record: records[0] });
      return bytes;
    };
    return {
      get binaryType() { return socket.binaryType; },
      set binaryType(value: string) { socket.binaryType = value as BinaryType; },
      get readyState() { return socket.readyState; },
      send: (data: Uint8Array) => { socket.send(Uint8Array.from(pass('h2a', data))); },
      close: (code?: number, reason?: string) => { socket.close(code, reason); },
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        const wrapped = type !== 'message' ? listener
          : (event: MessageEvent) => { listener({ data: Uint8Array.from(pass('broker', new Uint8Array(event.data as ArrayBuffer))) }); };
        if (type === 'message') this.#deliver = listener;
        listeners.set(listener, wrapped);
        socket.addEventListener(type, wrapped as (event: Event) => void);
      },
      removeEventListener: (type: string, listener: (event: unknown) => void) => {
        socket.removeEventListener(type, listeners.get(listener) as (event: Event) => void);
      },
    };
  };
}
