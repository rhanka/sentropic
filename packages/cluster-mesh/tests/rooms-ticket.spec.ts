import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkApps, readTicket, signTicket, type RoomsApp, type RoomsApps } from '../src/rooms/ticket.js';
import { rules, source } from './fixtures/rooms/script.js';

const now = 1_800_000_000_000; const hour = 3_600_000;
const mine = generateKeyPairSync('ed25519'); const past = generateKeyPairSync('ed25519'); const other = generateKeyPairSync('ed25519');
const app = (extra: Partial<RoomsApp> = {}): RoomsApp => ({ origins: ['https://games.example'], keys: [{ key: mine.publicKey, until: now + 24 * hour }], source, rules, rooms: 50, ...extra });
const apps: RoomsApps = {
  games: app({ keys: [{ key: mine.publicKey, until: now + 24 * hour }, { key: past.publicKey, until: now }] }),
  else: app({ origins: ['https://else.example'], keys: [{ key: other.publicKey, until: now + 24 * hour }] }),
};
const good = { app: 'games', game: 'line', room: 'A'.repeat(22), seats: 2, seat: 1, serial: 1, from: now, until: now + hour };
const read = (ticket: object, key = mine.privateKey) => readTicket(signTicket(ticket as typeof good, key), apps, now);

describe('rooms: the ticket', () => {
  it('should read a good ticket, with and without options', () => {
    expect(read(good)).toEqual({ v: 1, ...good, options: '' });
    expect(read({ ...good, options: 'BwgJ' })).toMatchObject({ options: 'BwgJ' });
    expect(read({ ...good, options: 'A'.repeat(683) })).toBeDefined(); // 512 bytes
    expect(read({ ...good, until: now + 24 * hour })).toBeDefined();
  });

  it.each<[string, object]>([
    ['a third seat of two', { seat: 3 }], ['the seat 0', { seat: 0 }], ['nine seats', { seats: 9 }], ['half a seat', { seat: 1.5 }],
    ['a serial of 0', { serial: 0 }], ['a serial as text', { serial: '1' }], ['a serial that is not safe', { serial: 2 ** 53 }],
    ['`until` before `from`', { until: now - 1 }], ['`until` equal to `from`', { until: now }], ['more than 24 hours', { until: now + 24 * hour + 1 }], ['a date as text', { from: String(now) }],
    ['a field that is not listed', { voice: true }], ['another version', { v: 2 }], ['another app', { app: 'none' }], ['an app of Object', { app: 'constructor' }],
    ['a short name of room', { room: 'A' }], ['a name of room with a path', { room: `../${'A'.repeat(19)}` }], ['a wrong name of game', { game: '__proto__' }],
    ['513 bytes of options', { options: 'A'.repeat(684) }], ['options that are not base64url', { options: 'a+b=' }], ['no room', { room: undefined }],
  ])('should refuse %s', (_what, wrong) => { expect(read({ ...good, ...wrong })).toBeUndefined(); });

  it('should refuse any signature but the one of a key of this app that has not stopped', () => {
    expect(read(good, other.privateKey)).toBeUndefined();
    expect(read({ ...good, app: 'else' })).toBeUndefined();
    expect(read(good, past.privateKey)).toBeUndefined();
    const [body = '', signature = ''] = signTicket(good, mine.privateKey).split('.');
    const changed = Buffer.from(JSON.stringify({ v: 1, ...good, seat: 2 })).toString('base64url');
    expect(readTicket(`${body}.${signature}`, apps, now)).toBeDefined();
    expect(readTicket(`${body}.${signature}`, apps, now + 24 * hour)).toBeUndefined();
    expect(readTicket(`${changed}.${signature}`, apps, now)).toBeUndefined();
    expect(readTicket(`${body}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`, apps, now)).toBeUndefined();
  });

  it('should refuse any other form, without an exception', () => {
    const text = signTicket(good, mine.privateKey);
    const raw = (body: string): string => { const part = Buffer.from(body).toString('base64url'); return `${part}.${sign(null, Buffer.from(part), mine.privateKey).toString('base64url')}`; };
    for (const wrong of [undefined, null, 1, {}, '', '.', 'a.b', `${text}.a`, `${text}=`, ` ${text}`, text.slice(0, -1), raw('null'), raw('[]'), raw('1'), raw('{'), raw('{"app":{}}')]) {
      expect(readTicket(wrong, apps, now)).toBeUndefined();
    }
    expect(readTicket(raw(`${JSON.stringify({ v: 1, ...good })}${' '.repeat(1_400)}`), apps, now)).toBeUndefined(); // over 2,048 characters
    expect(readTicket(raw(JSON.stringify({ v: 1, ...good }).replace('{', '{"__proto__":{},')), apps, now)).toBeUndefined();
  });
});

describe('rooms: the list of the apps', () => {
  const list = (extra: Partial<RoomsApp>, more: RoomsApps = {}) => () => checkApps({ games: app(extra), ...more });
  const key = (publicKey = mine.publicKey, until = now) => ({ key: publicKey, until });

  it('should accept a right list', () => { expect(list({}, { else: app({ origins: ['https://else.example'], keys: [key(other.publicKey)] }) })).not.toThrow(); });

  it('should refuse two apps with one key or one address, and the same one twice in an app', () => {
    expect(list({}, { else: app({ origins: ['https://else.example'] }) })).toThrow('else has a key that is listed twice');
    expect(list({}, { else: app({ keys: [key(other.publicKey)] }) })).toThrow('else has an address that is listed twice');
    expect(list({ keys: [key(), key()] })).toThrow('listed twice');
  });

  it('should refuse a script that is not the one announced, and values that would open more than intended', () => {
    expect(list({ source: `${source} ` })).toThrow('the script of games is not the one that is announced');
    for (const rooms of [0, 1.5, Number.NaN, Infinity]) expect(list({ rooms })).toThrow('number of rooms');
    for (const wrong of ['*', 'games.example', 'https://games.example/', 'https://games.example/a', 'null']) expect(list({ origins: [wrong] })).toThrow('wrong address');
    expect(list({ origins: [] })).toThrow('no address or no key');
    expect(list({ keys: [] })).toThrow('no address or no key');
    expect(list({ keys: [key(mine.privateKey as never)] })).toThrow('wrong key');
    expect(list({ keys: [key(generateKeyPairSync('x25519').publicKey)] })).toThrow('wrong key');
    expect(list({ keys: [key(mine.publicKey, Number.NaN)] })).toThrow('wrong key');
    expect(() => checkApps({ '../games': app() })).toThrow('wrong name');
  });
});
