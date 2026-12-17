// Records every trunk record between the published h2a client and the broker,
// under the client's own WebSocket connector. Without a lift the bytes pass
// through untouched, both ways.
//
// A lift neutralises one known mismatch on the wire, so that the next one shows
// its own error. Lifts are scaffolding, not a proposal of which side changes:
// each leaves a conforming record alone, and goes away with its mismatch.
import { strict as assert } from 'node:assert';
import { sign } from 'node:crypto';
import { canonicalBytes, encodeRecord, FrameDecoder, TRUNK_RECORD_MAX_BYTES } from '../../src/server/jcs-wire.ts';

export type WireRecord = Record<string, unknown>;
export interface WireEvent { readonly at: number; readonly from: 'broker' | 'h2a'; readonly record: WireRecord }
export const rowLifts = ['protocol-revision', 'boot-id', 'trunk-id', 'hard-expires-at', 'bye-kill-id'] as const;
/** Not a mismatch: h2a arms its own timer on the very instant the broker sends the
 * hard-expiry notice. One second more on the deadlines h2a reads lets the notice arrive. */
export type LiftName = typeof rowLifts[number] | 'deadline-slack';

const isDecimal = (value: unknown) => typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(value);
const bytesToDecimal = (value: unknown, encoding: 'hex' | 'base64url') =>
  isDecimal(value) ? value : BigInt('0x' + Buffer.from(String(value), encoding).toString('hex')).toString(10);

export class WireTap {
  readonly events: WireEvent[] = [];
  closeCode: number | undefined;
  readonly #lifts: ReadonlySet<LiftName>;
  readonly #privateKeyPem: string;
  #deliver: ((event: { readonly data: Uint8Array }) => void) | undefined;
  #raw: { send(data: Uint8Array): void } | undefined;
  /** The last number h2a itself used, and how many records the tap put in front. */
  #lastReal = 0;
  #offset = 0;

  constructor(lifts: readonly LiftName[], privateKeyPem: string) {
    this.#lifts = new Set(lifts);
    this.#privateKeyPem = privateKeyPem;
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

  /**
   * Hands the broker a record h2a did not send, next in the link's sequence. The
   * records h2a sends after it are renumbered by one, so the link stays gapless for
   * the broker's own sequence check.
   */
  emit(record: WireRecord): void {
    const next = { v: 1, ch: 0, ...record, s: this.#lastReal + this.#offset + 1 };
    this.#offset += 1;
    this.events.push({ at: Date.now(), from: 'h2a', record: next });
    this.#raw!.send(Uint8Array.from(encodeRecord(next, TRUNK_RECORD_MAX_BYTES)));
  }

  /** The `createSocket` of `createWebSocketTrunkConnector`. */
  readonly createSocket = (url: string) => {
    const socket = new WebSocket(url);
    this.#raw = socket;
    // A new socket is a new link, with its own numbering on both hops.
    this.#lastReal = 0;
    this.#offset = 0;
    const decoders = { broker: new FrameDecoder(), h2a: new FrameDecoder() };
    const listeners = new Map<unknown, (event: never) => void>();
    this.closeCode = undefined;
    socket.addEventListener('close', (event) => { this.closeCode = event.code; });

    const pass = (from: WireEvent['from'], bytes: Uint8Array): Uint8Array => {
      const records = decoders[from].push(bytes);
      assert.equal(records.length, 1, 'each frame carries one record');
      this.events.push({ at: Date.now(), from, record: records[0] });
      if (from === 'h2a') {
        this.#lastReal = records[0].s as number;
        const lifted = this.#liftH2a(records[0]);
        const renumbered = this.#offset === 0 ? lifted : { ...lifted, s: (lifted.s as number) + this.#offset };
        return renumbered === records[0] ? bytes : encodeRecord(renumbered, TRUNK_RECORD_MAX_BYTES);
      }
      const lifted = this.#liftBroker(records[0]);
      return lifted === records[0] ? bytes : encodeRecord(lifted, TRUNK_RECORD_MAX_BYTES);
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

  #liftBroker(record: WireRecord): WireRecord {
    if (record.t !== 'ready' && record.t !== 'authority.renew') return record;
    const lifted = { ...record };
    if (this.#lifts.has('boot-id')) lifted.bootId = bytesToDecimal(record.bootId, 'hex');
    if (this.#lifts.has('trunk-id')) lifted.trunkId = bytesToDecimal(record.trunkId, 'base64url');
    if (this.#lifts.has('hard-expires-at') && typeof record.hardExpiresAt === 'string') lifted.hardExpiresAt = Date.parse(record.hardExpiresAt);
    if (this.#lifts.has('deadline-slack')) {
      lifted.authorityExpiresAtMs = (record.authorityExpiresAtMs as number) + 1_000;
      if (typeof lifted.hardExpiresAt === 'number') lifted.hardExpiresAt += 1_000;
    }
    return lifted;
  }

  #liftH2a(record: WireRecord): WireRecord {
    if (record.t === 'auth' && this.#lifts.has('protocol-revision')) {
      const offered = record.protocolVersions as number[];
      if (offered.includes(2)) return record;
      const { nonce, meshId, endpoint, tenantId, serverTime } = this.last('broker', 'hello')!;
      const { t, ch, s, v, signature, ...auth } = { ...record, protocolVersions: [...offered, 2] } as WireRecord;
      const signed = canonicalBytes({ ...auth, nonce, meshId, endpoint, tenantId, serverTime });
      const envelope = { t, ch, s, ...(v === undefined ? {} : { v }) };
      return { ...envelope, ...auth, signature: sign(null, signed, this.#privateKeyPem).toString('base64') };
    }
    if (record.t === 'bye' && record.reason === 'killed' && record.killId === undefined && this.#lifts.has('bye-kill-id')) {
      return { ...record, killId: this.last('broker', 'kill')!.killId };
    }
    return record;
  }
}
