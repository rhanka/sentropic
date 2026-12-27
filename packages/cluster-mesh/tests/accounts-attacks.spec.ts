// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { eraseAgain, erasedIn, withdrawAll } from '../src/accounts/index.js';
import { Adult, Browser, families, Home, minutes } from './fixtures/accounts/homes.js';

// A answers for a, B for b. X is invited too, and wants to play with a: X's child x has the very nickname of b.
const shownBy = async (device: Browser): Promise<string> => ((await device.call('/devices', {}))[1] as { digits: string }).digits;
const erase = async (adult: Adult, id: string, code = adult.code): Promise<number> => (await adult.call('/people/erase', { id, code }))[0];

const tablesOf = (base: DatabaseSync): string[] => (base.prepare("select name from sqlite_schema where type = 'table' order by rowid").all() as { name: string }[]).map(({ name }) => name);
/** All that a table keeps, as text. */
const kept = (base: DatabaseSync, table: string): string => JSON.stringify(base.prepare(`select * from ${table}`).all());
const allKept = (base: DatabaseSync): string => tablesOf(base).map((table) => kept(base, table)).join();
/** The same rows in the tables of an earlier version, as a program of that time has left them. */
const older = (version: number, living: DatabaseSync): DatabaseSync => {
  const base = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  for (let step = 1; step <= version; step += 1) base.exec(readFileSync(new URL(`./fixtures/accounts/step-${step}.sql`, import.meta.url), 'utf8'));
  for (const table of tablesOf(base)) for (const row of living.prepare(`select * from ${table}`).all()) base.prepare(`insert into ${table} values (${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row));
  return base;
};

describe('accounts: the yes of two adults', () => {
  it('should create no automatic agreements and open play after six digits one way and two back', async () => {
    const { home, agreement, A, B, a, b } = await families();
    const c = await A.addChild([2, 2]);
    expect([agreement(A.id, a), agreement(a, A.id), agreement(a, c)]).toEqual(Array(3).fill(undefined));
    expect([agreement(a, b), agreement(A.id, B.id), agreement(a, B.id), agreement(a, a), agreement(a, 'nobody')]).toEqual(Array(5).fill(undefined));
    const said = await B.accept(b, await A.digits(a));
    expect([await A.friends(a), await B.friends(b)]).toEqual([
      expect.arrayContaining([{ id: b, nickname: [7, 6], kind: 'child', state: 'confirm' }]), expect.arrayContaining([{ id: a, nickname: [0, 10], kind: 'child', state: 'read', back: said!.back }])]);
    expect(agreement(a, b)).toBeUndefined();
    expect(await A.confirm(a, b, said!.back)).toBe(204);
    expect(agreement(a, b)).toBe(agreement(b, a)); expect(agreement(a, b)).toEqual(expect.any(String));
    expect(await home.agree(A, A.id, B, b)).toEqual(expect.any(String)); // an adult plays with a child: their own yes, and the yes of the parent
    expect([agreement(A.id, B.id), agreement(a, B.id)]).toEqual([undefined, undefined]);
  });

  it('should give nothing for stolen digits: B is refused, so nobody reads two digits to A', async () => {
    const { agreement, A, B, X, a, b, x } = await families();
    const digits = await A.digits(a);
    const stolen = await X.accept(x, digits); // X has overheard them, and types first
    expect(stolen).toBeDefined();
    expect(await B.accept(b, digits)).toBeUndefined();
    const [request] = (await A.friends(a)).filter(({ state }) => state === 'confirm');
    expect(request).toEqual({ id: x, nickname: [7, 6], kind: 'child', state: 'confirm' }); // the same nickname, and no digits to read
    expect(await A.confirm(a, x, stolen!.back === 42 ? 43 : 42)).toBe(404);
    expect(await A.confirm(a, b, stolen!.back)).toBe(404);
    expect([await X.confirm(a, x, stolen!.back), await X.confirm(x, a, stolen!.back)]).toEqual([404, 404]); // X knows the two digits, and cannot say yes in the place of A
    expect(agreement(a, x)).toBeUndefined();
    expect([await A.refuse(a, x), agreement(a, x), agreement(a, b)]).toEqual([204, undefined, undefined]);
    expect(await A.confirm(a, x, stolen!.back)).toBe(404);
  });

  it('should bind the exact person of the other phone, whatever nickname was asked for', async () => {
    const { home, agreement, A, B, X, a, b, x } = await families();
    const tablet = await home.tablet(A, a);
    for (const nickname of [[7, 6], [9, 9]]) expect(await tablet.call('/connections', { nickname })).toEqual([204, undefined]); // the same answer: somebody has it, or nobody
    expect([(await A.family()).people.find(({ id }) => id === a)!.wishes, (await B.family()).people[1]!.wishes, (await X.family()).people[1]!.wishes]).toEqual([[[7, 6], [9, 9]], [], []]);
    expect(await home.agree(A, a, B, b)).toEqual(expect.any(String));
    expect([agreement(a, b) === undefined, agreement(a, x)]).toEqual([false, undefined]);
    expect((await tablet.call('/friends'))[1]).toEqual([{ id: b, nickname: [7, 6], kind: 'child', state: 'yes' }, { id: 'wish-9-9', nickname: [9, 9], kind: 'child', state: 'waiting' }]);
  });

  it('should take six digits once, for ten minutes, and only the last ones', async () => {
    const { home, A, B, X, a, b, x } = await families();
    const old = await A.digits(a); const digits = await A.digits(a);
    expect(await B.accept(b, old)).toBeUndefined();
    expect(await B.accept(b, digits)).toBeDefined();
    expect(await X.accept(x, digits)).toBeUndefined();
    const same = await A.digits(a); // typed by both at the same instant
    expect((await Promise.all([B.accept(b, same), X.accept(x, same)])).filter((one) => one !== undefined)).toHaveLength(1);
    expect(await A.attach(a, await B.digits(b))).toBe(404); // those of a friend open no device
    const late = await A.digits(a); home.shift += 11 * minutes;
    expect(await B.accept(b, late)).toBeUndefined();
  });

  it('should count ten minutes from the six digits to the second yes', async () => {
    const { home, agreement, A, B, a, b } = await families();
    const digits = await A.digits(a); home.shift += 9 * minutes;
    const said = await B.accept(b, digits); home.shift += 2 * minutes;
    expect([await A.confirm(a, b, said!.back), agreement(a, b)]).toEqual([404, undefined]);
  });

  it('should neither count nor use up the right digits, when they come too late or to the side that gave them', async () => {
    const { home, A, B, a, b } = await families(); const digits = await A.digits(a);
    for (let i = 0; i < 6; i += 1) expect(await A.accept(a, digits)).toBeUndefined();
    expect([(await A.family()).locked, await B.accept(b, digits)]).toEqual([false, { id: a, back: expect.any(Number) }]);
    const late = await A.digits(a); home.shift += 11 * minutes;
    for (let i = 0; i < 6; i += 1) expect(await B.accept(b, late)).toBeUndefined();
    expect((await B.family()).locked).toBe(false);
  });

  it('should take one yes for two people of one family, with nothing to read back', async () => {
    const { agreement, A, a } = await families(); const c = await A.addChild([2, 2]);
    expect(agreement(a, c)).toBeUndefined();
    expect([await A.accept(c, await A.digits(a)), agreement(a, c)]).toEqual([{ id: a }, expect.any(String)]);
  });

  it('should never add two halves: a no ends both yes, and an exchange left unfinished is over after ten minutes', async () => {
    const { home, agreement, A, B, a, b } = await families();
    const first = await home.agree(A, a, B, b);
    expect(await B.refuse(b, a)).toBe(204);
    expect(agreement(a, b)).toBeUndefined();
    const half = await B.accept(b, await A.digits(a)); // B says yes again, A does not
    expect(agreement(a, b)).toBeUndefined();
    home.shift += 11 * minutes;
    expect(await A.confirm(a, b, half!.back)).toBe(404);
    expect((await A.friends(a)).filter(({ id }) => id === b)).toEqual([]);
    const second = await home.agree(A, a, B, b);
    expect(second).toEqual(expect.any(String)); expect(second).not.toBe(first); // a room keeps the name with which it began
    // Each adult writes their own yes alone: on a line that has lost the other one, the base refuses to end the exchange.
    const last = await B.accept(b, await A.digits(a)); home.base.exec(`update may_play_with set yes_a = null, yes_b = null where back = ${last!.back}`);
    expect([await A.confirm(a, b, last!.back), agreement(a, b)]).toEqual([503, undefined]);
  });

  it('should take every signer from the session: nobody acts for the child of another family', async () => {
    const { home, agreement, A, B, X, a, b } = await families();
    const name = await home.agree(A, a, B, b); const tablet = await home.tablet(A, a);
    expect([await X.digits(a), await X.accept(a, await B.digits(b)), await X.confirm(a, b, 10), await X.refuse(a, b), await X.detach(a), await X.attach(a, await shownBy(new Browser(home)))]).toEqual(['', undefined, 404, 404, 404, 404]);
    expect((await X.call('/people/erase', { id: a, code: X.code }))[0]).toBe(404);
    // A child is not an adult, and has no code to give.
    for (const [call, body] of [['/people/child', { nickname: [1, 1], code: '4821', declared: true }], ['/connections/digits', { for: a }], ['/connections/refuse', { for: a, id: b }], ['/devices/detach', { for: a }], ['/people/erase', { id: a, code: '4821' }]] as const) expect(await tablet.call(call, body)).toEqual([404, undefined]);
    expect([await tablet.call('/family'), agreement(a, b), tablet.who?.person]).toEqual([[404, undefined], name, a]);
  });
});

describe("accounts: a parent's phone left open", () => {
  it('should open nothing without the code of the parent, and stop everything without it', async () => {
    const { home, agreement, A, B, a, b } = await families();
    const tablet = new Browser(home); const digits = await shownBy(tablet); const from = await B.digits(b);
    expect([await A.addChild([3, 3], '0007'), await A.attach(a, digits, ''), await A.accept(a, from, '7350')]).toEqual(['', 404, undefined]);
    expect((await A.call('/people/me', { nickname: [1, 7], code: '2580', declared: true }))[0]).toBe(404); // the code cannot be chosen again
    expect([await A.attach(a, digits), await A.accept(a, from)]).toEqual([204, { id: b, back: expect.any(Number) }]); // the digits were not lost
    const said = await B.accept(b, await A.digits(a)); expect([await A.confirm(a, b, said!.back, '0007'), agreement(a, b)]).toEqual([404, undefined]);
    await home.agree(A, a, B, b);
    expect([await A.refuse(a, b), await A.detach(a), agreement(a, b), tablet.who]).toEqual([204, 204, undefined, undefined]);
  });

  it('should erase nobody without the code, and with it also in a family that the owner has closed', async () => {
    const { home, agreement, A, B, a, b } = await families(); const name = await home.agree(A, a, B, b);
    expect([(await A.call('/people/erase', { id: a }))[0], (await A.call('/people/erase', { id: A.id, code: '0007' }))[0], agreement(a, b)]).toEqual([404, 404, name]);
    home.invited.clear();
    expect([(await A.call('/people/erase', { id: A.id, code: A.code }))[0], A.who]).toEqual([204, undefined]);
    expect(await B.forgot()).toBe(204); await B.signIn();
    expect((await B.call('/people/erase', { id: b, code: B.code }))[0]).toBe(404); // a forgotten code: the owner first, then a new one
  });

  it('should refuse every code when the one that is kept cannot be read', async () => {
    const { home, A } = await families(); home.base.exec("update person set code = 'broken' where kind = 'adult'");
    expect([(await A.call('/people/child', { nickname: [3, 3], code: A.code, declared: true }))[0], home.logs]).toEqual([404, []]);
  });

  it('should lock after five wrong tries, whatever was typed, and open again after an hour', async () => {
    const { home, A, B, a, b } = await families(); const tablet = new Browser(home);
    for (const code of ['1000', '1001', '1002', '1003', '1004']) expect(await A.attach(a, await shownBy(tablet), code)).toBe(404);
    expect([await A.attach(a, await shownBy(tablet)), (await A.family()).locked, (await B.family()).locked]).toEqual([404, true, false]);
    home.shift += 61 * minutes;
    expect([await A.attach(a, await shownBy(tablet)), (await A.family()).locked]).toEqual([204, false]);
    // Guessed digits count too: the right ones come too late.
    const real = await A.digits(a);
    for (let i = 0; i < 5; i += 1) expect(await B.accept(b, String((Number(real) + 1 + i) % 1_000_000).padStart(6, '0'))).toBeUndefined();
    expect(await B.accept(b, real)).toBeUndefined();
    // So do the two digits read back.
    home.shift += 61 * minutes; const said = await B.accept(b, await A.digits(a));
    for (let i = 1; i <= 5; i += 1) expect(await A.confirm(a, b, 10 + ((said!.back! - 10 + i) % 90))).toBe(404);
    expect([await A.confirm(a, b, said!.back), home.accounts.agreement(a, b)]).toEqual([404, undefined]);
  });

  it('M2 should allow router-only child pairing after the owner approves code recovery', async () => {
    const { home, A, B, a } = await families();
    const suspended = await A.addChild([2, 2]);
    expect(home.accounts.parental.withdraw(A.who!.session, suspended, 'all', () => undefined)).toMatchObject({ state: 'suspended' });
    const tablet = await home.tablet(A, a);
    expect(await home.agree(A, A.id, B, B.id)).toEqual(expect.any(String));
    const digitsBeforeRecovery = await A.digits(A.id);
    expect((await A.call('/people/forgot', {}))[0]).toBe(404);
    expect(tablet.who?.person).toBe(a);
    expect(await A.forgot(B.subject)).toBe(404);
    expect(await A.forgot()).toBe(204);
    expect(tablet.who).toBeUndefined();
    await A.signIn();
    home.invited.add((await A.family()).number);
    const code = '2580';
    expect((await A.call('/people/me', { nickname: [1, 7], code, declared: true }))[0]).toBe(204);
    expect((await A.family()).people.find(({ id }) => id === a)?.state).toBe('active');
    expect((await A.family()).people.find(({ id }) => id === suspended)?.state).toBe('suspended');
    expect(await A.attach(a, await shownBy(tablet), code)).toBe(204);
    expect(tablet.who?.person).toBe(a);
    expect(home.accounts.agreement(A.id, B.id)).toBeUndefined();
    expect(await B.accept(B.id, digitsBeforeRecovery)).toBeUndefined();
  });

  it('should ask the owner again after a forgotten code, and after an account that was erased and made again', async () => {
    const { home, agreement, A, a } = await families(); const { number } = await A.family(); const tablet = await home.tablet(A, a); const { session } = tablet.who!;
    expect([await A.forgot(), A.who, tablet.who, home.accounts.isLive(session)]).toEqual([204, undefined, undefined, false]); // every device is out
    await A.signIn(); expect((await A.call('/people/forgot', {}))[0]).toBe(404); // one new number for each yes of the owner
    expect([agreement(A.id, a), await A.family()]).toEqual([undefined, expect.objectContaining({ number: expect.not.stringMatching(number), invited: false, ready: false })]);
    expect((await A.call('/people/me', { nickname: [1, 7], code: '2580', declared: true }))[0]).toBe(404);
    home.invited.add((await A.family()).number);
    expect((await A.call('/people/me', { nickname: [1, 7], code: '2580', declared: true }))[0]).toBe(204);
    expect(agreement(A.id, a)).toBeUndefined();
    expect((await A.call('/people/erase', { id: A.id, code: '2580' }))[0]).toBe(204);
    await A.signIn();
    expect(await A.family()).toEqual({ number: expect.not.stringMatching(number), invited: false, ready: false, locked: false, again: false, people: [] });
  });

  it.each(['0000', '1234', '9876', '12', '12345', 'abcd', '４８２１', 4821])('should refuse %j as the code of a parent', async (code) => {
    const home = new Home(); const adult = new Adult(home, 'sign-in-n', '4821');
    await adult.signIn(); home.invited.add((await adult.family()).number);
    expect(await adult.call('/people/me', { nickname: [1, 7], code, declared: true })).toEqual([404, undefined]);
  });
});

describe('accounts: a device', () => {
  it('should be the child only in the browser that showed the digits', async () => {
    const { home, A, a } = await families();
    const [tablet, photo] = [new Browser(home), new Browser(home)]; const digits = await shownBy(tablet);
    expect([tablet.who, (await tablet.call('/me'))[0]]).toEqual([undefined, 401]);
    expect(await A.attach(a, digits)).toBe(204);
    expect([tablet.who?.person, (await tablet.call('/me'))[1]]).toEqual([a, { id: a, nickname: [0, 10], kind: 'child' }]);
    photo.cookies.set('__Host-accounts', digits);
    expect([photo.who, await A.attach(a, digits)]).toEqual([undefined, 404]);
    expect([await A.attach(A.id, await shownBy(photo)), photo.who]).toEqual([404, undefined]); // a phone becomes the one of an adult by the sign-in alone
    expect((await tablet.call('/devices', {}))[0]).toBe(404); // somebody holds this device: sign out first
  });

  it('should say who answers for it when another invited adult was faster, and start again', async () => {
    const { home, A, X, a, x } = await families(); const tablet = new Browser(home); const digits = await shownBy(tablet);
    expect([await X.attach(x, digits), await A.attach(a, digits)]).toEqual([204, 404]); // the phone of the parent says no
    expect(tablet.who?.person).toBe(x);
    await tablet.call('/session/end', {});
    expect([tablet.who, await A.attach(a, await shownBy(tablet)), tablet.who?.person]).toEqual([undefined, 204, a]);
  });

  it('should be out as soon as it is detached, and stay out', async () => {
    const { home, A, B, a, b } = await families();
    const name = await home.agree(A, a, B, b);
    const [one, two, other] = [await home.tablet(A, a), await home.tablet(A, a), await home.tablet(B, b)]; const { session } = one.who!;
    expect([home.accounts.isLive(session), (await A.family()).people[1]!.devices]).toEqual([true, 2]);
    expect(await A.detach(a)).toBe(204);
    expect([home.accounts.isLive(session), one.who, two.who, other.who?.person]).toEqual([false, undefined, undefined, b]);
    expect([(await one.call('/me'))[0], (await one.call('/connections/cancel', { id: b }))[0], home.accounts.agreement(a, b)]).toEqual([401, 401, name]);
  });

  it('should end by itself: 90 days for a child, 30 for an adult', async () => {
    const { home, A, a } = await families(); const tablet = await home.tablet(A, a); const { session } = tablet.who!;
    home.shift += 31 * 1_440 * minutes; expect([A.who, tablet.who?.person]).toEqual([undefined, a]);
    home.shift += 60 * 1_440 * minutes; expect([tablet.who, home.accounts.isLive(session)]).toEqual([undefined, false]);
  });

  it('should not let strangers fill the place of the digits, nor keep those that a device has replaced', async () => {
    const { home, A, B, a, b } = await families(); const tablet = new Browser(home); const old = await shownBy(tablet); const digits = await shownBy(tablet);
    for (let i = 0; i < 99; i += 1) expect((await new Browser(home).call('/devices', {}))[0]).toBe(200);
    expect((await new Browser(home).call('/devices', {}))[0]).toBe(404);
    expect([await A.attach(a, old), await A.attach(a, digits), tablet.who?.person]).toEqual([404, 204, a]);
    expect(await home.agree(A, a, B, b)).toEqual(expect.any(String)); // two adults still can
  });

  it('L1 checks the host rate limit before reserving a waiting device', async () => {
    const closed = new Home(undefined, [], { allowDeviceRequest: undefined });
    expect((await new Browser(closed).call('/devices', {}))[0]).toBe(429);
    const home = new Home(undefined, [], { allowDeviceRequest: async (request) => request.headers.has('x-test-allowed') });
    for (let i = 0; i < 101; i += 1) expect((await new Browser(home).call('/devices', {}))[0]).toBe(429);
    const device = new Browser(home);
    expect((await device.call('/devices', {}, { 'content-type': 'application/json', 'x-test-allowed': 'yes' }))[0]).toBe(200);
  });
});

describe('accounts: a no', () => {
  it('should hold even if the app was not told, or fails when it is told', async () => {
    const { home, agreement, A, B, a, b } = await families(); const tablet = await home.tablet(A, a);
    for (const changed of [() => undefined, () => { throw new Error('the app is lost'); }]) {
      expect(await home.agree(A, a, B, b)).toEqual(expect.any(String));
      home.changed = changed;
      expect([await tablet.call('/connections/cancel', { id: b }), agreement(a, b)]).toEqual([[204, undefined], undefined]); // the child stops alone
    }
    expect(home.logs).toEqual(['changed failed']);
    const seen: unknown[] = []; home.changed = () => undefined; await home.agree(A, a, B, b);
    home.changed = () => { seen.push(agreement(a, b)); };
    expect([await B.refuse(b, a), await B.refuse(b, a)]).toEqual([204, 404]);
    expect(seen[0]).toBeUndefined(); expect(seen.length).toBeGreaterThan(0); // told after the write, never before
  });

  it('should close the whole family that leaves the list of the owner, and leave the no to the others', async () => {
    const { home, agreement, A, B, a, b } = await families(); const name = await home.agree(A, a, B, b); const { number } = await B.family();
    await A.accept(a, await A.digits(A.id)); await B.accept(b, await B.digits(B.id));
    const [tablet, digits] = [await home.tablet(A, a), await B.digits(b)];
    home.invited.delete(number);
    expect([agreement(a, b), agreement(b, a), agreement(B.id, b), (await tablet.call('/friends'))[1]]).toEqual([undefined, undefined, undefined, [expect.objectContaining({ id: A.id })]]);
    expect([await B.addChild([1, 1]), await B.digits(b), await B.attach(b, await shownBy(new Browser(home))), await A.accept(a, digits)]).toEqual(['', '', 404, { id: b, back: expect.any(Number) }]);
    expect(agreement(a, b)).toBeUndefined();
    await A.refuse(a, b); home.invited.add(number);
    expect([agreement(a, b), agreement(B.id, b), name]).toEqual([undefined, expect.any(String), expect.any(String)]);
  });
});

describe('accounts: an agreement that the app has ended', () => {
  /** A new program on the same base, where these adults sign in again. */
  const restart = async (home: Home, ...adults: Adult[]): Promise<Adult[]> => { const next = new Home(home.base, home.invited); return Promise.all(adults.map(async ({ subject, code, id }) => { const phone = Object.assign(new Adult(next, subject, code), { id }); await phone.signIn(); return phone; })); };
  const asked = async (...adults: Adult[]): Promise<boolean[]> => Promise.all(adults.map(async (adult) => (await adult.family()).again));
  const whom = async (adult: Adult, who: string): Promise<string[]> => (await adult.family()).people.find(({ id }) => id === who)!.withdrawn.map(({ id }) => id).sort();

  it('should be asked again of each adult who had one in force, also after a restart, and of nobody else', async () => {
    const { home, A, B, a, b } = await families(); const N = await home.adult('sign-in-n', [2, 2], '5836'); await home.agree(A, a, B, b);
    await A.accept(a, await A.digits(A.id)); await B.accept(b, await B.digits(B.id));
    await N.accept(N.id, await A.digits(A.id)); expect(await asked(A, B, N)).toEqual([false, false, false]); // a yes on one side only is no agreement
    withdrawAll(home.base); const [phone, other, third] = await restart(home, A, B, N) as [Adult, Adult, Adult];
    expect([await asked(phone, other, third), await whom(phone, a), await whom(phone, A.id), await whom(other, b), await whom(third, N.id)]).toEqual([[true, true, false], [A.id, b].sort(), [a], [B.id, a].sort(), []]);
    await phone.accept(A.id, await third.digits(N.id)); withdrawAll(home.base); // the same two, with the yes on the other side
    const [last, closed, never] = await restart(home, A, B, N) as [Adult, Adult, Adult]; expect(await asked(last, closed, never)).toEqual([true, true, false]);
    const { number } = await closed.family(); last.home.invited.delete(number); expect([await asked(last, closed), await whom(last, a)]).toEqual([[true, false], [A.id]]); // a family that the owner has closed had none in force
    last.home.invited.add(number); expect([await asked(last, closed), await whom(last, a)]).toEqual([[true, true], [A.id, b].sort()]); // until it is open again
  });

  it('should be asked until all of them are given again or refused, not until the first answer', async () => {
    const { home, A, B, a, b } = await families(); await home.agree(A, a, B, b); await B.accept(b, await B.digits(B.id));
    withdrawAll(home.base); const [phone, other] = await restart(home, A, B) as [Adult, Adult];
    await phone.accept(a, await phone.digits(A.id)); expect([await asked(phone, other), await whom(phone, a)]).toEqual([[true, true], [b]]);
    const half = await other.accept(b, await phone.digits(a)); expect([await asked(phone, other), await whom(phone, a)]).toEqual([[true, true], [b]]); // one yes of two
    phone.home.shift += 11 * minutes; await phone.signIn(); expect([await phone.confirm(a, b, half!.back), await whom(phone, a)]).toEqual([404, [b]]); // nobody has finished
    await phone.home.agree(phone, a, other, b); expect([await asked(phone, other), await whom(phone, a), await whom(other, b)]).toEqual([[false, true], [], [B.id]]);
    expect([await other.refuse(B.id, b), await asked(other), await other.refuse(B.id, b)]).toEqual([204, [false], 404]);
  });

  it('should never be asked again once a person has ended it, before or after, on either side', async () => {
    const { home, A, B, X, a, b, x } = await families(); await home.agree(A, a, B, b); await home.agree(A, a, X, x);
    await A.accept(a, await A.digits(A.id)); await B.accept(b, await B.digits(B.id)); await X.accept(x, await X.digits(X.id));
    await A.refuse(a, A.id); await B.refuse(b, a);
    withdrawAll(home.base); const [phone, other, third] = await restart(home, A, B, X) as [Adult, Adult, Adult]; expect([await whom(phone, a), await whom(other, b), await whom(third, x)]).toEqual([[x], [B.id], [X.id, a].sort()]);
    await third.accept(x, await phone.digits(a)); expect([await phone.refuse(a, x), await phone.friends(a), await asked(phone), await whom(third, x)]).toEqual([204, [], [false], [X.id]]); // one no, for both, and also for what was begun
    await phone.accept(a, await phone.digits(A.id)); await phone.refuse(a, A.id); withdrawAll(home.base); expect(await asked(...await restart(home, A, X))).toEqual([false, true]); // what waits goes on waiting, and nothing else comes
  });

  it('should never be told to a child, nor in the lists of the players, and leave with whoever is erased', async () => {
    const { home, A, B, a, b } = await families(); await home.agree(A, a, B, b); await B.accept(b, await B.digits(B.id));
    withdrawAll(home.base); const [phone, other] = await restart(home, A, B) as [Adult, Adult]; const tablet = await phone.home.tablet(phone, a);
    expect([(await tablet.call('/friends'))[1], (await tablet.call('/me'))[1], (await tablet.call('/family'))[0], (await phone.call('/friends'))[1], (await phone.call('/me'))[1]]).toEqual([[], { id: a, nickname: [0, 10], kind: 'child' }, 404, [], { id: A.id, nickname: [1, 7], kind: 'adult' }]);
    expect([(await phone.call('/people/erase', { id: a, code: A.code }))[0], await asked(phone), await whom(other, b)]).toEqual([204, [false], [B.id]]);
    phone.home.base.prepare('update person set nickname = null where id = ?').run(B.id); expect([await whom(other, b), await asked(other)]).toEqual([[], [false]]); // no rule does this; the tables would let it, and a page never gets a person without a nickname
  });

  it.each([1, 2])('should be asked on a base of version %i of the tables too, which loses nothing when it is opened', async (version) => {
    const { home, A, B, a, b } = await families(); const name = await home.agree(A, a, B, b); const old = older(version, home.base); const before = allKept(old);
    const opened = new Home(old, home.invited); expect([opened.accounts.agreement(a, b), Object.assign(new Browser(opened), { cookies: A.cookies }).who?.person]).toEqual([name, A.id]);
    expect(tablesOf(old).slice(0, 5).map((table) => kept(old, table)).join()).toBe(before + ',[]'.repeat(3 - version));
    const late = older(version, home.base); withdrawAll(late); const [phone, other] = await restart(new Home(late, home.invited), A, B) as [Adult, Adult];
    expect([phone.home.accounts.agreement(a, b), await asked(phone, other), await whom(phone, a), await whom(other, b)]).toEqual([undefined, [true, true], [b], [a]]);
  });

  it('should be noted in the same turn as the withdrawal, or not at all', async () => {
    const { home, agreement, A, B, a, b } = await families(); const name = await home.agree(A, a, B, b); home.base.exec("create temp trigger fails before delete on may_play_with begin select raise(abort, 'the disk is full'); end");
    expect(() => { withdrawAll(home.base); }).toThrow('the disk is full'); expect([await asked(A, B), agreement(a, b)]).toEqual([[false, false], name]);
    home.base.exec('drop trigger fails; insert into withdrawn select a, b from may_play_with'); withdrawAll(home.base); expect(agreement(a, b)).toBeUndefined(); // and a note that is there already stops nothing
  });
});

describe('accounts: a base that was lost, or put back', () => {
  it('L3 reapplies a suspension from after the copy before any parent signs in', async () => {
    const { home, A, a } = await families();
    const copy = older(2, home.base);
    const rights = home.accounts.parental;
    const parent = A.who!.session;
    rights.detach(parent, a, () => undefined);
    const stops: { childId: string; revision: number }[] = [];
    expect(rights.withdraw(parent, a, 'all', (stop) => { stops.push(stop); return undefined; })).toMatchObject({ state: 'suspended' });
    withdrawAll(copy, stops);
    const restored = new Home(copy, home.invited);
    const phone = new Adult(restored, A.subject, A.code);
    await phone.signIn();
    expect((await phone.family()).people.find(({ id }) => id === a)).toMatchObject({ state: 'suspended', devices: 0 });
    expect(restored.accounts.parental.family(phone.who!.session)?.children[0]).toMatchObject({ revision: stops[0]!.revision + 1 });
    expect(await phone.attach(a, await shownBy(new Browser(restored)))).toBe(404);
    copy.close();
  });

  it('should bring back no device and no yes from a copy, not even inside a family, and keep the people', async () => {
    const { home, A, B, a, b } = await families(); const [name, tablet] = [await home.agree(A, a, B, b), await home.tablet(A, a)]; expect(await home.agree(A, A.id, B, B.id)).toBeDefined();
    const c = await A.addChild([2, 2]);
    await A.accept(c, await A.digits(a));
    const folder = mkdtempSync(join(tmpdir(), 'accounts-')); home.base.prepare('vacuum into ?').run(join(folder, 'copy')); const copy = new DatabaseSync(join(folder, 'copy'));
    expect([await B.refuse(b, a), await A.refuse(a, c)]).toEqual([204, 204]); // after the copy, which still has every yes
    withdrawAll(copy);
    const again = new Home(copy, home.invited); const [phone, other] = [new Adult(again, 'sign-in-a', '4821'), new Adult(again, 'sign-in-b', '7350')];
    for (const device of [A, tablet]) { const back = new Browser(again); for (const [key, value] of device.cookies) back.cookies.set(key, value); expect([back.who, (await back.call('/me'))[0]]).toEqual([undefined, 401]); }
    await phone.signIn(); await other.signIn();
    expect((await phone.family()).people.map(({ id, devices, friends }) => [id, devices, friends])).toEqual([[A.id, 1, []], [a, 0, []], [c, 0, []]]);
    expect([again.accounts.agreement(a, b), again.accounts.agreement(A.id, a), again.accounts.agreement(a, c)]).toEqual([undefined, undefined, undefined]);
    expect([await phone.accept(c, await phone.digits(a)), again.accounts.agreement(a, c)]).toEqual([{ id: a }, expect.any(String)]);
    expect((await again.tablet(phone, a)).who?.person).toBe(a); // the code of before still opens
    const last = await again.agree(phone, a, other, b); expect(last).toEqual(expect.any(String)); expect(last).not.toBe(name);
    copy.close(); rmSync(folder, { recursive: true });
  });

  it('should have no agreement in force on a new base, and ask the owner again for everybody', async () => {
    const { home, A, a, b } = await families(); await home.agree(A, a, A, b);
    const empty = new Home(new DatabaseSync(':memory:'), home.invited); const phone = new Adult(empty, 'sign-in-a', '4821'); await phone.signIn();
    expect([empty.accounts.agreement(a, b), empty.accounts.agreement(A.id, a), empty.accounts.isLive('x'), (await phone.family()).invited]).toEqual([undefined, undefined, false, false]);
  });

  it('should keep nothing of an agreement that has ended, of an exchange that was left, or of a session that is too old', async () => {
    const { home, A, B, a, b } = await families(); const count = (table: string) => (home.base.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;
    const [lines, sessions] = [count('may_play_with'), count('session')];
    await home.agree(A, a, B, b); expect(home.base.prepare('select back, until from may_play_with').all()).toEqual(Array(lines + 1).fill({ back: null, until: null }));
    await A.refuse(a, b); expect(count('may_play_with')).toBe(lines);
    await B.accept(b, await A.digits(a)); await home.tablet(A, a); expect([count('may_play_with'), count('session')]).toEqual([lines + 1, sessions + 1]);
    home.shift += 91 * 1_440 * minutes; await A.signIn(); // the next write, whatever it is
    expect([count('may_play_with'), count('session')]).toEqual([lines, 1]);
  });

  it('should keep nothing of a child who is erased, nor of a family whose adult leaves', async () => {
    // The links between the tables erase the rest, even if the app has opened its base without them.
    const { home, agreement, A, B, X, a, b } = await families(new Home(new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })));
    await home.agree(A, a, B, b); const tablet = await home.tablet(A, a);
    expect([await erase(A, a), agreement(a, b), tablet.who, await erase(B, B.id), B.who]).toEqual([204, undefined, undefined, 204, undefined]);
    const all = [a, b, B.id, createHash('sha256').update('sign-in-b').digest('base64url')]; const left = (id: string): string[] => tablesOf(home.base).filter((table) => kept(home.base, table).includes(id));
    expect([...all, X.id].map(left)).toEqual([['erased'], ['erased'], ['erased'], [], ['person', 'session']]);
    eraseAgain(home.base, [a, b, B.id]); expect(all.map(left)).toEqual([[], [], [], []]); // the app has marked them outside
  });
});

describe('accounts: an erasure, and the copies of before', () => {
  it('L2 cleans host data for every erased family member and rolls back on failure', async () => {
    const base = new DatabaseSync(':memory:');
    let fail = true;
    const clean = (ids: readonly string[]) => {
      for (const id of ids) base.prepare('delete from host_data where person = ?').run(id);
      if (fail) throw new Error('disk');
      return undefined;
    };
    const { A, B, a, b } = await families(new Home(base, [], { onErase: clean, onRecovery: clean }));
    base.exec('create table host_data (person text primary key)');
    for (const id of [A.id, a, B.id, b]) base.prepare('insert into host_data values (?)').run(id);
    const copy = older(2, base);
    copy.exec('create table host_data (person text primary key)');
    for (const id of [A.id, a, B.id, b]) copy.prepare('insert into host_data values (?)').run(id);
    expect(await A.forgot()).toBe(503);
    expect(A.who?.person).toBe(A.id);
    expect(await erase(A, A.id)).toBe(503);
    expect(erasedIn(base)).toEqual([]);
    expect(base.prepare('select person from host_data').all()).toHaveLength(4);

    fail = false;
    expect(await erase(A, A.id)).toBe(204);
    expect(erasedIn(base).sort()).toEqual([A.id, a].sort());
    const remaining = [B.id, b].map((person) => ({ person }));
    expect(base.prepare('select person from host_data').all()).toEqual(remaining);
    eraseAgain(copy, [A.id], (ids) => {
      for (const id of ids) copy.prepare('delete from host_data where person = ?').run(id);
      return undefined;
    });
    expect(copy.prepare('select person from host_data').all()).toEqual(remaining);
    copy.close();
  });

  it('should keep the id in the same write, and until the app says that its mark is outside: no time and no restart takes it away', async () => {
    const { home, A, B, a, b } = await families();
    expect([await erase(A, a, '0007'), await erase(A, b), erasedIn(home.base)]).toEqual([404, 404, []]);
    for (const part of ['insert on erased', 'delete on person']) { // the disk is full before the one or the other
      home.base.exec(`create temp trigger fails before ${part} begin select raise(abort, 'the disk is full'); end`);
      expect([part, await erase(A, a), erasedIn(home.base), (await A.family()).people.length]).toEqual([part, 503, [], 2]); home.base.exec('drop trigger fails');
    }
    home.base.prepare('insert into erased values (?)').run(a); expect([await erase(A, a), erasedIn(home.base)]).toEqual([204, [a]]); // an id that is there already stops nothing
    withdrawAll(home.base); expect(erasedIn(home.base)).toEqual([a]); // a copy can have it too, with a mark that has never left
    home.shift += 400 * 1_440 * minutes; await A.signIn(); const phone = new Adult(new Home(home.base, home.invited), 'sign-in-b', B.code); await phone.signIn(); expect(erasedIn(home.base)).toEqual([a]);
    expect(await erase(phone, B.id)).toBe(204); eraseAgain(home.base, [a]); expect(erasedIn(home.base).sort()).toEqual([B.id, b].sort());
  });

  it('should take a family out of a copy with the id of the adult alone, whoever was a child in it', async () => {
    const { home, A, B, X, a, b, x } = await families(); const c = await B.addChild([2, 2]); await home.agree(X, x, B, c); await B.accept(b, await B.digits(B.id));
    withdrawAll(home.base); await A.signIn(); await B.signIn(); await home.tablet(B, c); await home.agree(A, a, B, b); const copy = older(2, home.base); // it has the devices, the yes and what is to be asked again
    const left = (...ids: string[]): string[] => tablesOf(copy).filter((table) => ids.some((id) => kept(copy, table).includes(id)));
    const d = await B.addChild([3, 3]); expect([await erase(B, c), await erase(B, B.id), erasedIn(home.base).sort()]).toEqual([204, 204, [b, c, d, B.id].sort()]);
    for (const id of [B.id, b, c]) expect(left(id)).toEqual(expect.arrayContaining(['person'])); expect(left(B.id, b, c)).toEqual(['person', 'may_play_with', 'session', 'withdrawn']);
    eraseAgain(copy, [B.id]); expect([left(B.id, b, c, d), left(A.id, a), left(X.id, x)]).toEqual([[], ['person', 'session', 'child_rights'], ['person', 'child_rights']]);
    const after = allKept(copy); eraseAgain(copy, [d, c, B.id, 'A'.repeat(16)]); expect(allKept(copy)).toBe(after); // nobody has these ids here
    const phone = new Adult(new Home(copy, home.invited), 'sign-in-b', B.code); await phone.signIn(); expect(await phone.family()).toMatchObject({ invited: false, ready: false, people: [] }); // somebody new for this service
  });

  it('should obey any mark, also for a family that nobody has erased: only the app may write in the place of the marks', async () => {
    const { home, A, B, a, b } = await families(); await home.agree(A, a, B, b); await A.accept(a, await A.digits(A.id)); const people = (): unknown[] => home.base.prepare('select id from person order by id').all().map(({ id }) => id); const others = people().filter((id) => id !== B.id && id !== b);
    eraseAgain(home.base, [B.id]); expect([B.who, people(), erasedIn(home.base), home.accounts.agreement(a, b), home.accounts.agreement(A.id, a)]).toEqual([undefined, others, [], undefined, expect.any(String)]);
  });

  it('should be done again at each start, on a base of any version, and touch nothing when one id has another form', async () => {
    const { home, A, a, b } = await families();
    for (const version of [1, 2]) { const old = older(version, home.base); expect(erasedIn(older(version, home.base))).toEqual([]); for (const _start of [1, 2]) { eraseAgain(old, [a, a]); expect([kept(old, 'person').includes(a), kept(old, 'may_play_with').includes(a), kept(old, 'person').includes(b)]).toEqual([false, false, true]); } }
    const before = allKept(home.base);
    for (const wrong of ['', `marks/erased/${a}`, `${a}x`, a.slice(1), `${a}\n`, "x' or '1' = '1--", 'é'.repeat(16)]) expect(() => { eraseAgain(home.base, [a, wrong]); }, wrong).toThrow('not the id of a person');
    expect([allKept(home.base), (await A.family()).people.length]).toEqual([before, 2]); eraseAgain(home.base, []); expect(allKept(home.base)).toBe(before);
  });
});
