import { createHash, sign, verify, type KeyObject } from 'node:crypto';
import type { Ticket } from '@sentropic/contracts/rooms';

// The right to one seat of one room, signed by the app (Ed25519). It names no person.

/** One app of the service. */
export interface RoomsApp {
  /** The addresses of its pages, `https://…` without a path. */
  readonly origins: readonly string[];
  /** Its public Ed25519 keys, and when each one stops: from then on its tickets are refused, even to come back. */
  readonly keys: readonly { readonly key: KeyObject; readonly until: number }[];
  /** The script that holds the rules of its games, and its SHA-256 in lower-case hexadecimal. */
  readonly source: string;
  readonly rules: string;
  /** How many rooms it may have at one time. */
  readonly rooms: number;
}
export type RoomsApps = Readonly<Record<string, RoomsApp>>;
export type SignedTicket = Ticket & { readonly options: string };

const day = 86_400_000;
const fields = new Set(['v', 'app', 'game', 'room', 'seats', 'seat', 'serial', 'from', 'until', 'options']);
const name = /^[a-z0-9][a-z0-9-]{0,63}$/;
const compact = /^([\w-]{1,1961})\.([\w-]{86})$/; // 2,048 characters at most; a signature has 64 bytes
const isText = (value: unknown, form: RegExp): boolean => typeof value === 'string' && form.test(value);
const isWhole = (value: unknown, least: number, most: number): value is number => Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;

export function signTicket(ticket: Omit<Ticket, 'v'>, privateKey: KeyObject): string {
  const body = Buffer.from(JSON.stringify({ v: 1, ...ticket })).toString('base64url');
  return `${body}.${sign(null, Buffer.from(body), privateKey).toString('base64url')}`;
}

/**
 * The ticket, if one of the apps has signed it with a key that has not stopped, and if it is well formed. The room decides
 * about the present time, the serial and the address of the page.
 */
export function readTicket(text: unknown, apps: RoomsApps, now: number): SignedTicket | undefined {
  const [, body, signature] = (typeof text === 'string' && compact.exec(text)) || [];
  if (body === undefined || signature === undefined) return undefined;
  let ticket: Record<string, unknown> | null;
  try { ticket = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return undefined; }
  const app = typeof ticket?.app === 'string' && Object.hasOwn(apps, ticket.app) ? apps[ticket.app] : undefined;
  if (!ticket || !app) return undefined;
  const signed = Buffer.from(signature, 'base64url');
  if (!app.keys.some(({ key, until }) => now < until && verify(null, Buffer.from(body), key, signed))) return undefined;
  const { v, game, room, seats, seat, serial, from, until, options = '' } = ticket;
  const good = v === 1 && Object.keys(ticket).every((field) => fields.has(field)) // an older service must never ignore a new limit
    && isText(game, name) && isText(room, /^[\w-]{22}$/) && isText(options, /^[\w-]{0,683}$/) // 16 and 512 bytes
    && isWhole(seats, 1, 8) && isWhole(seat, 1, seats) && isWhole(serial, 1, Number.MAX_SAFE_INTEGER)
    && isWhole(until, 1, Number.MAX_SAFE_INTEGER) && isWhole(from, Math.max(1, until - day), until - 1);
  return good ? { ...(ticket as unknown as Ticket), options: options as string } : undefined;
}

/** Refuses the whole list when one app is wrong, or when two share a key or an address: neither could be told from the other. */
export function checkApps(apps: RoomsApps): void {
  const seen = new Set<string>();
  const once = (app: string, what: string, value: string): void => {
    if (seen.has(value)) throw new Error(`Rooms: ${app} has ${what} that is listed twice`);
    seen.add(value);
  };
  for (const [app, { origins, keys, source, rules, rooms }] of Object.entries(apps)) {
    if (!name.test(app)) throw new Error('Rooms: an app has a wrong name');
    if (!isWhole(rooms, 1, 10_000)) throw new Error(`Rooms: ${app} has a wrong number of rooms`);
    if (origins.length === 0 || keys.length === 0) throw new Error(`Rooms: ${app} has no address or no key`);
    if (createHash('sha256').update(source).digest('hex') !== rules) throw new Error(`Rooms: the script of ${app} is not the one that is announced`);
    for (const origin of origins) {
      if (!URL.canParse(origin) || new URL(origin).origin !== origin) throw new Error(`Rooms: ${app} has a wrong address`);
      once(app, 'an address', origin);
    }
    for (const { key, until } of keys) {
      if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519' || !isWhole(until, 1, Number.MAX_SAFE_INTEGER)) throw new Error(`Rooms: ${app} has a wrong key`);
      once(app, 'a key', key.export({ type: 'spki', format: 'der' }).toString('base64'));
    }
  }
}
