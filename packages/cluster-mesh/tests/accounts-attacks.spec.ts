import { describe, expect, it } from 'vitest';
import { Adult, Browser, families, Home, minutes } from './fixtures/accounts/homes.js';

// A answers for a, B for b. X is invited too, and wants to play with a: X's child x has the very nickname of b.
const shownBy = async (device: Browser): Promise<string> => ((await device.call('/devices', {}))[1] as { digits: string }).digits;

describe('accounts: the yes of two adults', () => {
  it('should let a family play together at once, and two families after six digits one way and two back', async () => {
    const { home, agreement, A, B, a, b } = await families();
    const c = await A.addChild([2, 2]);
    expect([agreement(A.id, a), agreement(a, A.id), agreement(a, c)]).toEqual(Array(3).fill(expect.any(String)));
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
    expect((await tablet.call('/friends'))[1]).toEqual([expect.objectContaining({ id: A.id, state: 'yes' }), { id: b, nickname: [7, 6], kind: 'child', state: 'yes' }, { id: 'wish-9-9', nickname: [9, 9], kind: 'child', state: 'waiting' }]);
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
    // Each adult writes their own yes alone, even on a line that has lost the other one.
    const last = await B.accept(b, await A.digits(a)); home.base.exec(`update may_play_with set yes_a = null, yes_b = null where back = ${last!.back} and ended_at is null`);
    expect([await A.confirm(a, b, last!.back), agreement(a, b)]).toEqual([204, undefined]);
  });

  it('should take every signer from the session: nobody acts for the child of another family', async () => {
    const { home, agreement, A, B, X, a, b } = await families();
    const name = await home.agree(A, a, B, b); const tablet = await home.tablet(A, a);
    expect([await X.digits(a), await X.accept(a, await B.digits(b)), await X.confirm(a, b, 10), await X.refuse(a, b), await X.detach(a), await X.attach(a, await shownBy(new Browser(home)))]).toEqual(['', undefined, 404, 404, 404, 404]);
    expect((await X.call('/people/erase', { id: a }))[0]).toBe(404);
    // A child is not an adult, and has no code to give.
    for (const [call, body] of [['/people/child', { nickname: [1, 1], code: '4821', declared: true }], ['/connections/digits', { for: a }], ['/connections/refuse', { for: a, id: b }], ['/devices/detach', { for: a }], ['/people/erase', { id: a }]] as const) expect(await tablet.call(call, body)).toEqual([404, undefined]);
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
    for (let i = 1; i <= 5; i += 1) expect(await A.confirm(a, b, 10 + ((said!.back - 10 + i) % 90))).toBe(404);
    expect([await A.confirm(a, b, said!.back), home.accounts.agreement(a, b)]).toEqual([404, undefined]);
  });

  it('should ask the owner again after a forgotten code, and after an account that was erased and made again', async () => {
    const { home, agreement, A, a } = await families(); const { number } = await A.family();
    expect([(await A.call('/people/forgot', {}))[0], (await A.call('/people/forgot', {}))[0]]).toEqual([204, 404]); // one new number for each yes of the owner
    expect([agreement(A.id, a), await A.family()]).toEqual([undefined, expect.objectContaining({ invited: false, ready: false })]);
    expect((await A.call('/people/me', { nickname: [1, 7], code: '2580', declared: true }))[0]).toBe(404);
    home.invited.add((await A.family()).number);
    expect((await A.call('/people/me', { nickname: [1, 7], code: '2580', declared: true }))[0]).toBe(204);
    expect(agreement(A.id, a)).toEqual(expect.any(String));
    expect((await A.call('/people/erase', { id: A.id }))[0]).toBe(204);
    await A.signIn();
    expect(await A.family()).toEqual({ number: expect.not.stringMatching(number), invited: false, ready: false, locked: false, people: [] });
  });

  it.each(['0000', '1234', '9876', '12', '12345', 'abcd', '４８２１', 4821])('should refuse %j as the code of a parent', async (code) => {
    const home = new Home(); const adult = new Adult(home, 'sign-in-n', '4821');
    await adult.signIn(); home.invited.add((await adult.family()).number);
    expect(await adult.call('/people/me', { nickname: [1, 7], code, declared: true })).toEqual([404, undefined]);
  });
});
