// @sentropic/contracts/rooms. It depends on nothing. Both sides copy this block as it is.

/** What a room starts from. */
export interface Start {
  readonly seats: number; //        1 to 8
  readonly seed: Uint8Array; //     16 bytes drawn by the service: the only chance the rules have, never sent to a device
  readonly options: Uint8Array; //  `Ticket.options`: 512 bytes at most, empty if there are none
}
/** A script is one classic script that defines `var rooms: Record<string, RoomCode>`, one entry for each game that it holds. */
export interface RoomCode { open(port: RoomPort, start: Start, saved?: Uint8Array): Room }
export interface RoomPort {
  send(seat: number | 'all', message: Uint8Array): void; // 1 to 8,192 bytes; a seat without a device gets nothing
  close(seat?: number): void; //                            ends the connection of one seat, or the room
}
/**
 * The app owes (*: the service checks it, and ends the room with `failed`):
 * - every method has finished when it returns: no promise*, no clock*, no chance of its own*, 1 s at most*;
 * - `save` gives 8,192 bytes at most*, and `open` with them gives the same room;
 * - `present(seat, true)` comes at each new connection of a seat, even twice in a row, and sends it the whole state;
 * - the seat is the argument, never a byte of the message. A wrong, late or repeated command changes nothing, throws nothing;
 * - `close()` when nobody needs the room any more: every seat that was taken has left, or was cut after it said that it knows
 *   the end. Not at the result: the same players play again in the same room.
 * The service owes:
 * - one call at a time for a room, and the messages of a connection in their order;
 * - what a call sends leaves after its `save`. If the process of the rules stops: `open` with the last `save`, then `present`
 *   for each seat that is here. A command can be lost then, or at a cut: the device sees it in the whole state, and repeats it;
 * - an end for every room: 10 minutes without anyone, 1 hour without a message, 12 hours in any case.
 */
export interface Room {
  present(seat: number, here: boolean): void;
  receive(seat: number, message: Uint8Array): void;
  step?(): void; // when it exists: 60 calls per second on average, late ones caught up. Refused until delivery 4
  save(): Uint8Array;
}

/** The right to one seat, without the name of anyone. Text: base64url(JSON) '.' base64url(Ed25519 signature of the first part). */
export interface Ticket {
  readonly v: 1;
  readonly app: string; //      its name in the list of the service
  readonly game: string; //     a key of `rooms`
  readonly room: string; //     16 random bytes in base64url, drawn by the app
  readonly seats: number; //    1 to 8
  readonly seat: number; //     1 to `seats`
  readonly serial: number; //   1, then higher for each new ticket of the same seat
  readonly from: number; //     ms since 1970, 5 minutes ahead of the service at most
  readonly until: number; //    ms since 1970, 24 hours after `from` at most
  readonly options?: string; // base64url
}
// Refused: a field that is not listed; `until` not after `from`; other `game`, `seats` or `options` than the first ticket of
// the room; a page of another address than those of the app. A free seat opens until `until`, a seat already taken until the
// end of the room.
// The seat belongs to the device on which its player asked for it last (`take`), with the same ticket or a higher `serial`. Any
// other device that comes back, by itself or in a page loaded again, gets `replaced`, and changes nothing. What a device had
// sent on an attempt that it gave up never counts, even if it arrives after the next one.

/** `<base>/rooms/ws`. Binary messages belong to the app, text to the service. The first text of each side, then `?` gets `!`. */
export interface Hello { //         within 5 s, 4,096 bytes
  readonly ticket: string;
  readonly rules: string;
  readonly device: string; //       12 random bytes in base64url, drawn by `connect`, or the end of the `life` that it was given
  readonly take?: boolean; //       its player has just asked for the seat: sent until the first answer, for 30 s at most
  readonly life?: string;
}
export interface Place {
  readonly seat: number;
  readonly life: string; //       drawn when the room opens, then `device`: a room that ended and opens again has another one
  readonly connection: number; // 1, then one more each time this seat is taken: for voice, later
}
// Any other text gets `unknown`, and changes nothing. A device ignores a text that it does not know.

/** Why a connection ends. 4000 to 4009 are final, listed or not. After any other code, the device comes back by itself. */
export const ends = {
  done: 4000, //      the rules closed the room
  failed: 4001, //    the rules broke what they owe: the room is lost
  replaced: 4002, //  another device has taken the seat
  refused: 4003, //   reason: `ticket`, `origin`, `early`, `late`, `serial` or `room`
  limit: 4004, //     more than 60 messages or 16,384 bytes in a second
  version: 4005, //   other rules than those of the room, or than the newest if there is no room; reason: their SHA-256
  over: 4006, //      the room of `Hello.life` has ended, or the service has started again
  dismissed: 4007, // the rules closed this seat
  full: 4010, elsewhere: 4011, slow: 4012, moved: 1001,
} as const;

export type State = 'opening' | 'open' | 'lost' | 'closed'; // `lost`: it tries again by itself
export interface Connection {
  readonly state: State;
  readonly place?: Place; //                                     from the first `open`
  onState(tell: (state: State, end?: { readonly code: number; readonly reason: string }) => void): () => void;
  receive(listen: (message: Uint8Array) => void): () => void; // to call in the same turn as `connect`
  send(message: Uint8Array): void; //                            in order while `open`, dropped otherwise; over 8,192 bytes it throws
  retry(): void; //  the page is visible again, the network is back: tries at once, or checks the connection that looks open
  close(): void;
}
export interface ConnectOptions {
  readonly rules: string; // SHA-256 of the script in lower-case hexadecimal, as in the manifest of the release
  readonly life?: string; // the last `place.life`, after a reload of the page
  readonly take?: boolean; // the player has just opened the link or pressed "play here"; never when the page calls by itself
  readonly base?: string; // address of the service, `https://…`; without it, the one of the page
}
export type Connect = (ticket: string, options: ConnectOptions) => Connection;

// End of the contract. What follows is `connect` for the browser, over WebSocket; a second way, for the networks that refuse it, comes later.

/** What `connect` takes from the browser. A test gives its own network, clock and chance. */
export interface ConnectPorts {
  readonly socket: (address: string) => WebSocket;
  readonly now: () => number;
  readonly after: (ms: number, run: () => void) => () => void; // returns how to cancel it
  readonly random: () => number; // from 0 to 1
  readonly bytes: (length: number) => Uint8Array; // drawn at random
  readonly page: () => string; // the address of the page, without its path
}

const maxBytes = 8_192;
/** In ms. `open`: to get a place; `ask`: silence before a question; `answer`: to answer it; `steady`: a connection that lasted. */
const times = { open: 5_000, ask: 5_000, answer: 2_500, look: 250, wait: 2_000, first: 50, steady: 10_000, take: 30_000 } as const;
const isFinal = (code: number): boolean => code >= 4_000 && code < 4_010;
const isPlace = (value: unknown): value is Place => {
  const place = value as Partial<Place> | null;
  return typeof place?.life === 'string' && typeof place.seat === 'number' && typeof place.connection === 'number';
};

export function connectWith(ports: ConnectPorts): Connect {
  return (ticket, { rules, life: kept, take = false, base }) => {
    const address = `${(base ?? ports.page()).replace(/\/+$/, '').replace(/^http/, 'ws')}/rooms/ws`;
    // A storage can give anything back. The name of this device is the end of `life`: a page loaded again is the same device.
    let life = kept !== undefined && /^[\w-]{28}$/.test(kept) ? kept : undefined;
    const device = life?.slice(-16) ?? btoa(String.fromCharCode(...ports.bytes(12))).replace(/\+/g, '-').replace(/\//g, '_');
    const states = new Set<Parameters<Connection['onState']>[0]>();
    const listeners = new Set<(message: Uint8Array) => void>();
    let state: State = 'opening';
    let place: Place | undefined;
    let current: { readonly socket: WebSocket; ask(): void; drop(): void; end(code: number, reason: string): void } | undefined;
    let cancelWait: (() => void) | undefined;
    let attempt = 0;

    /** A fault of the app is told to its page, and stops neither the other listeners nor the connection. */
    const each = <T>(all: Set<T>, tell: (one: T) => void): void => {
      for (const one of [...all]) try { tell(one); } catch (error) { ports.after(0, () => { throw error; }); }
    };
    const turn = (next: State, end?: { readonly code: number; readonly reason: string }): void => {
      if (state === next || state === 'closed') return;
      state = next;
      each(states, (tell) => tell(next, end));
    };
    // What the player asked for lapses: a phone that finds its network much later must not take the seat from the device in use now.
    const started = ports.now();
    const asks = (): boolean => { const age = ports.now() - started; return take && !place && age >= 0 && age < times.take; };

    function open(): void {
      cancelWait = undefined;
      const socket = ports.socket(address);
      socket.binaryType = 'arraybuffer';
      let ended = false; let heard = ports.now(); let asked: number | undefined; let placed: number | undefined;
      const ask = (): void => { asked ??= ports.now(); socket.send('?'); };
      const drop = (): void => {
        ended = true; current = undefined; stopTimer();
        socket.onopen = socket.onmessage = socket.onclose = null;
        socket.close();
      };
      const end = (code: number, reason: string): void => {
        if (ended) return;
        drop();
        if (isFinal(code)) { turn('closed', { code, reason }); return; }
        // Only a connection that lasted counts as a success: a network that cuts just after the first answer would be tried without end.
        if (placed !== undefined && ports.now() - placed >= times.steady) attempt = 0;
        turn('lost', { code, reason });
        if (state === 'closed') return;
        cancelWait = ports.after(Math.min(times.wait, times.first * 2 ** attempt) * (0.5 + ports.random() / 2), open);
        attempt = Math.min(attempt + 1, 10);
      };
      // A phone that changes network often keeps a dead connection open: ask, and leave it if nothing comes back.
      const look = (): void => {
        const now = ports.now();
        if (asked !== undefined && now - asked >= times.answer) { end(1_006, 'silent'); return; }
        if (asked === undefined && now - heard >= times.ask) ask();
        stopTimer = ports.after(times.look, look);
      };
      let stopTimer = ports.after(times.open, () => end(1_006, 'late'));
      current = { socket, ask, drop, end };
      socket.onopen = () => socket.send(JSON.stringify({ ticket, rules, device, ...(asks() ? { take: true } : {}), ...(life === undefined ? {} : { life }) } satisfies Hello));
      socket.onmessage = ({ data }: { data: unknown }) => {
        heard = ports.now(); asked = undefined;
        if (typeof data !== 'string') { if (placed !== undefined) each(listeners, (listen) => listen(new Uint8Array(data as ArrayBuffer))); return; }
        if (placed !== undefined) return; // an answer to `?`, or a text that this version does not know
        let first: unknown; try { first = JSON.parse(data); } catch { return; }
        if (!isPlace(first)) return;
        place = first; life = first.life; placed = heard;
        stopTimer(); stopTimer = ports.after(times.look, look);
        turn('open');
      };
      socket.onclose = ({ code, reason }) => end(code, String(reason));
      socket.onerror = () => undefined; // `onclose` follows
    }
    open();

    return {
      get state() { return state; },
      get place() { return place; },
      onState(tell) { states.add(tell); return () => { states.delete(tell); }; },
      receive(listen) { listeners.add(listen); return () => { listeners.delete(listen); }; },
      send(message) {
        if (message.length > maxBytes) throw new RangeError('8,192 bytes at most');
        if (state === 'open') current?.socket.send(message);
      },
      retry() {
        attempt = 0;
        if (cancelWait) { cancelWait(); open(); } else if (state === 'open') current?.ask(); // or it looks open and is dead
        else if (current) { current.drop(); open(); } // one that began before the network was back
      },
      close() {
        turn('closed', { code: 1_000, reason: '' });
        current?.end(1_000, ''); cancelWait?.(); cancelWait = undefined;
      },
    };
  };
}

export const connect: Connect = connectWith({
  socket: (address) => new WebSocket(address),
  now: () => Date.now(),
  after: (ms, run) => { const timer = setTimeout(run, ms); return () => { clearTimeout(timer); }; },
  random: () => Math.random(),
  bytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
  page: () => location.origin,
});
