// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it } from 'vitest';
import { createStopList, type StopList } from '../src/accounts/index.js';

const minute = 60_000;
/** The id of `sign-in-a`, written out: the list of an owner has it, so it never changes. */
const idOfA = '4lme5a_OpYfD_nuyIPuVQghRMVwYKuMVh8w--ldjOfs';

let now: number; let list: Set<string>; let people: StopList; let app: { closed: boolean; first?: { id: string; at: number } };
/** A sign-in on a phone, `ago` before its return to the app, and what this phone sends after it. */
const signIn = (subject: string, ago = 0) => { const [at, until] = [Math.floor((now - ago) / 1_000), now + 5 * minute]; return () => new Request('https://games.example', { headers: { cookie: `site=${subject}; at=${at}; until=${until}` } }); };
type Phone = ReturnType<typeof signIn>;
/** As `site-login` in this made-up app: a session of five minutes from the return, for a parent to come in, and the time of the sign-in itself, in seconds. */
const readSession = async (request: Request) => { const [, userId, at, until] = /^site=(.*); at=(\d+); until=(\d+)$/u.exec(request.headers.get('cookie') ?? '') ?? []; return userId && Number(until) > now ? { userId, authTime: Number(at) } : null; };
/** The rule of the README. The list looks at no time: a real app has to write it too. */
const signedIn = async (request: Request): Promise<string | undefined> => { const session = await readSession(request); return session && Math.abs(now / 1_000 - session.authTime) <= 60 ? session.userId : undefined; };
const idOf = async (subject: string) => (await people.here(signIn(subject)()))!.id;

/** What an app does with it, as the README says. */
async function close(phone: Phone): Promise<boolean> { const who = await people.here(phone()); if (who?.listed) app = { closed: true }; return who?.listed ?? false; }
async function open(phone: Phone): Promise<boolean> {
  const who = await people.here(phone()); const { first } = app;
  if (who?.listed) app = first && now - first.at < 10 * minute && people.areTwo(first.id, who.id) ? { closed: false } : { ...app, first: { id: who.id, at: now } };
  return !app.closed;
}

describe('accounts: the list of those who may stop the app', () => {
  beforeEach(async () => { now = 1_000_000; list = new Set(); app = { closed: false }; people = createStopList({ signedIn, isListed: (id) => list.has(id) }); for (const one of ['a', 'b', 'c']) list.add(await idOf(`sign-in-${one}`)); });

  it('should give each person an id that says nothing of them, for the list to have or not', async () => {
    expect(await people.here(signIn('sign-in-a')())).toEqual({ id: idOfA, listed: true });
    expect(await people.here(signIn('somebody@example.org')())).toEqual({ id: expect.stringMatching(/^[\w-]{43}$/u), listed: false });
    expect([await close(signIn('sign-in-x')), await people.here(new Request('https://games.example'))]).toEqual([false, undefined]);
  });

  it('should close with one person, and open with two different ones: two phones of one person are one', async () => {
    expect([await close(signIn('sign-in-a')), app.closed]).toEqual([true, true]);
    expect([await open(signIn('sign-in-a')), await open(signIn('sign-in-a')), people.areTwo(idOfA, idOfA)]).toEqual([false, false, false]);
    expect([await open(signIn('sign-in-b')), app.closed]).toEqual([true, false]);
  });

  describe('when somebody leaves the list between the two', () => {
    beforeEach(async () => { await close(signIn('sign-in-a')); expect(await open(signIn('sign-in-b'))).toBe(false); });

    it('should no longer count the first one: the second is now the first, and a third is needed', async () => {
      list.delete(await idOf('sign-in-b')); expect(await open(signIn('sign-in-c'))).toBe(false); expect(await open(signIn('sign-in-b'))).toBe(false); expect(await open(signIn('sign-in-a'))).toBe(true);
    });
    it('should refuse the second one, while the first goes on waiting', async () => {
      list.delete(await idOf('sign-in-c')); expect(await open(signIn('sign-in-c'))).toBe(false); expect(await open(signIn('sign-in-a'))).toBe(true);
    });
    it('should stay closed without whoever closed it, who cannot open it any more', async () => {
      list.delete(idOfA); expect([app.closed, await open(signIn('sign-in-a')), await close(signIn('sign-in-a'))]).toEqual([true, false, false]); expect(await open(signIn('sign-in-c'))).toBe(true);
    });
    it('should open for nobody once fewer than two are left', async () => {
      list.delete(idOfA); list.delete(await idOf('sign-in-b')); for (const one of ['a', 'b', 'c', 'c', 'b', 'a']) expect(await open(signIn(`sign-in-${one}`)), one).toBe(false);
    });
  });

  it('should never take an id of another form, even when the list says yes to all', async () => {
    people = createStopList({ signedIn, isListed: () => true }); const right = 'b'.repeat(43); expect(people.areTwo(idOfA, right)).toBe(true);
    for (const wrong of ['', 'somebody@example.org', 'b'.repeat(42), 'b'.repeat(44), `${right}\n`, ` ${right}`, undefined as never, [right] as never]) expect([people.areTwo(idOfA, wrong), people.areTwo(wrong, idOfA)], String(wrong)).toEqual([false, false]);
  });

  it.each([['cannot be read', () => { throw new Error('no such file'); }], ['answers later', (async () => true) as never]])('should have nobody in a list that %s', async (_, isListed) => {
    const b = await idOf('sign-in-b'); people = createStopList({ signedIn, isListed });
    expect([await people.here(signIn('sign-in-a')()), people.areTwo(idOfA, b)]).toEqual([{ id: idOfA, listed: false }, false]); expect(await close(signIn('sign-in-a'))).toBe(false);
  });

  it.each([['later', async () => { throw new Error('the sign-in server is away'); }], ['at once', () => { throw new Error('no cookie can be read'); }]])('should have nobody here when the sign-in fails %s', async (_, failing) => {
    people = createStopList({ signedIn: failing, isListed: () => true }); expect([await people.here(signIn('sign-in-a')()), await close(signIn('sign-in-a')), app.closed]).toEqual([undefined, false, false]);
  });

  it('should have here whoever the sign-in names at this question, and keep nothing of it: how long it names them is up to the app', async () => {
    const [phone, other] = [signIn('sign-in-a'), signIn('sign-in-b')]; expect([await close(phone), await open(phone)]).toEqual([true, false]);
    now += minute + 1_000; expect([await people.here(phone()), await close(phone), await open(other)]).toEqual([undefined, false, false]);
    expect(await open(signIn('sign-in-b'))).toBe(true); // the first one said so a minute ago, and still counts
  });

  it('should neither close nor open with a sign-in of more than a minute, while its cookie still lets a parent in', async () => {
    const phone = signIn('sign-in-a'); const late = signIn('sign-in-b', 9 * minute); // it took nine minutes to come back
    expect([(await readSession(late()))?.userId, await people.here(late()), await close(late)]).toEqual(['sign-in-b', undefined, false]);
    now += minute; expect(await close(phone)).toBe(true); expect(await open(signIn('sign-in-b'))).toBe(false);
    for (const more of [1_000, 3 * minute, 58_000]) { now += more; expect([(await readSession(phone()))?.userId, await people.here(phone()), await open(phone), await close(phone)]).toEqual(['sign-in-a', undefined, false, false]); }
    now += 1_000; expect(await readSession(phone())).toBeNull();
  });
});
