import { describe, expect, it } from 'vitest';
import type { Family, Nickname } from '../src/accounts/index.js';
import { Adult, Browser, families, Home } from './fixtures/accounts/homes.js';

/** The calls that take something. */
const withParts = ['/devices/attach', '/devices/detach', '/people/me', '/people/child', '/people/erase', '/connections/cancel', '/connections/digits', '/connections/accept', '/connections/confirm', '/connections/refuse'];

describe('accounts: the first visit', () => {
  it('should give a number to an adult whom nobody has invited, and nothing else', async () => {
    const home = new Home(); const adult = new Adult(home, 'sign-in-n', '4821');
    expect([await adult.signIn(), adult.who, (await adult.call('/me'))[0], (await adult.call('/friends'))[1]]).toEqual([204, undefined, 404, []]);
    const family = await adult.family();
    expect(family).toEqual({ number: expect.stringMatching(/^[1-9]\d{8}$/u), invited: false, ready: false, locked: false, people: [] });
    const visit = { nickname: [1, 7], code: '4821', declared: true };
    expect((await adult.call('/people/me', visit))[0]).toBe(404);
    await adult.signIn(); expect((await adult.family()).number).toBe(family.number); // the same person, the same number
    home.invited.add(family.number);
    for (const wrong of [{ ...visit, declared: undefined }, { ...visit, nickname: 'Max' }, { ...visit, nickname: [24, 0] }, { ...visit, nickname: [0, 20] }, { ...visit, nickname: [0.5, 1] }, { ...visit, nickname: [1, 7, 2] }]) expect((await adult.call('/people/me', wrong))[0]).toBe(404);
    expect((await adult.call('/people/me', visit))[0]).toBe(204);
    expect((await adult.call('/me'))[1]).toEqual({ id: adult.who!.person, nickname: [1, 7], kind: 'adult' });
    expect((await adult.call('/people/child', { nickname: [0, 0], code: '4821' }))[0]).toBe(404); // « I am their parent or guardian » is not ticked
  });

  it('should draw one number for a sign-in, whatever it tries: nobody can look for one that is still in the list', async () => {
    const phone = new Browser(new Home()); const numberOf = async (subject: string) => { phone.cookies.set('site', subject); await phone.call('/session', {}); return ((await phone.call('/family'))[1] as Family).number; };
    const first = await numberOf('sign-in-n');
    await numberOf('sign-in-m'); expect(await numberOf('sign-in-n')).toBe(first); // another account on the same phone
    expect([(await phone.call('/session/end', {}))[0], (await phone.call('/family'))[0], await numberOf('sign-in-n')]).toEqual([204, 401, first]);
    expect([(await phone.call('/people/forgot', {}))[0], await numberOf('sign-in-n')]).toEqual([404, first]); // there is no code to forget
  });

  it('should forget an adult who never finished it, once their session is over', async () => {
    const home = new Home(); const adult = new Adult(home, 'sign-in-n', '4821'); await adult.signIn(); const { number } = await adult.family();
    home.shift += 31 * 86_400_000; await new Adult(home, 'sign-in-m', '4821').signIn();
    expect(home.base.prepare('select sign_in from person').all()).toEqual([{ sign_in: 'sign-in-m' }]);
    await adult.signIn(); expect((await adult.family()).number).not.toBe(number);
  });

  it('should keep one session for an adult whom nobody knows yet, and one for each phone of the others', async () => {
    const { home, A } = await families(); const signIns = async (subject: string) => { const phones = [1, 2, 3].map(() => new Adult(home, subject, '4821')); for (const phone of phones) await phone.signIn(); return Promise.all(phones.map(async (phone) => (await phone.call('/family'))[0])); };
    expect([await signIns('sign-in-n'), await signIns('sign-in-a'), (await A.family()).people[0]!.devices]).toEqual([[401, 401, 200], [200, 200, 200], 4]);
    await A.signIn(); expect((await A.family()).people[0]!.devices).toBe(4); // the same phone, once more
  });

  it('should open no session without a sign-in, and keep one for a browser', async () => {
    const home = new Home(); const [nobody, adult] = [new Browser(home), new Adult(home, 'sign-in-n', '4821')];
    expect([await nobody.call('/session', {}), nobody.cookies.size]).toEqual([[401, undefined], 0]);
    await adult.signIn(); const before = adult.cookies.get('__Host-accounts'); await adult.signIn();
    expect(adult.cookies.get('__Host-accounts')).not.toBe(before);
    expect(home.base.prepare('select count(*) as sessions from session').get()).toEqual({ sessions: 1 });
    expect([(await adult.call('/session/end', {}))[0], adult.cookies.size, (await adult.call('/family'))[0]]).toEqual([204, 0, 401]);
  });
});

describe('accounts: what a player sees', () => {
  it('should show the friends asked for to this player and their adult alone, five at most', async () => {
    const { home, A, a } = await families(); const tablet = await home.tablet(A, a);
    const wishes: Nickname[] = [[9, 9], [9, 9], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5]];
    for (const nickname of [...wishes, [99, 0], 'Max', ['06 12', '34 56'], [0, 0, 0], null]) expect(await tablet.call('/connections', { nickname })).toEqual([204, undefined]);
    const kept = [[9, 9], [1, 1], [2, 2], [3, 3], [4, 4]];
    expect((await A.family()).people.map((one) => one.wishes)).toEqual([[], kept]);
    expect(((await tablet.call('/friends'))[1] as { nickname: Nickname; state: string }[]).filter(({ state }) => state === 'waiting').map(({ nickname }) => nickname)).toEqual(kept);
    expect([(await tablet.call('/connections/cancel', { id: 'wish-9-9' }))[0], (await tablet.call('/connections/cancel', { id: 'wish-9-9' }))[0]]).toEqual([204, 404]);
    expect((await A.family()).people[1]!.wishes).toEqual(kept.slice(1));
  });

  it('should keep no text of anybody: no cookie, no parent’s code, no word of a page', async () => {
    const { home, A, B, a, b } = await families(); const tablet = await home.tablet(A, a); await home.agree(A, a, B, b);
    await tablet.call('/connections', { nickname: [3, 3], message: 'meet me at the park' });
    await A.call('/people/child', { nickname: [2, 2], code: A.code, declared: true, name: 'Made Up' });
    const all = ['person', 'may_play_with', 'session'].map((table) => JSON.stringify(home.base.prepare(`select * from ${table}`).all())).join();
    for (const secret of ['park', 'Made', '"4821', '4821"', A.cookies.get('__Host-accounts')!, tablet.cookies.get('__Host-accounts')!]) expect(all).not.toContain(secret);
    expect(home.logs).toEqual([]);
  });
});

describe('accounts: the calls', () => {
  const said = async (who: Browser, name: string, body?: unknown, type?: string): Promise<unknown[]> =>
    [...(await who.call(name, body, type === undefined ? undefined : { 'content-type': type })), who.last!.headers.get('cache-control')];

  it('should refuse without a reason, and let no cache keep an answer', async () => {
    const { home, A } = await families(); const nobody = new Browser(home);
    for (const name of ['/me', '/friends', '/family']) expect([name, ...(await said(nobody, name))]).toEqual([name, 401, undefined, 'no-store']);
    for (const name of ['/session', '/session/end', '/people/forgot', '/connections', ...withParts]) expect([name, ...(await said(nobody, name, {}))]).toEqual([name, 401, undefined, 'no-store']);
    for (const name of [...withParts, '/nothing']) for (const body of [{}, [], null, '{"for":', { for: {}, id: 7, digits: [], code: true, nickname: {}, declared: true }]) {
      expect([name, ...(await said(A, name, body))]).toEqual([name, 404, undefined, 'no-store']);
    }
    expect((await said(A, '/family'))[2]).toBe('no-store');
    expect(home.logs).toEqual([]);
  });

  it('should take a write only as JSON, by POST, and small: a page of another site cannot send it', async () => {
    const { home, agreement, A, B, a, b } = await families(); const name = await home.agree(A, a, B, b); const no = { for: a, id: b };
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', '']) expect((await said(A, '/connections/refuse', no, type))[0]).toBe(404);
    expect((await said(A, '/connections/refuse', { ...no, more: 'x'.repeat(2_000) }))[0]).toBe(413);
    expect([(await A.call('/people/forgot'))[0], (await said(new Browser(home), '/devices', {}, 'text/plain'))[0], agreement(a, b)]).toEqual([404, 404, name]);
    expect((await said(A, '/connections/refuse', no, 'application/json; charset=utf-8'))[0]).toBe(204);
  });

  it('should give one cookie, which no page can read and no other site can send', async () => {
    const { home, A } = await families(); const tablet = new Browser(home); const flags = 'HttpOnly; Secure; SameSite=Strict';
    await tablet.call('/devices', {}); const shown = tablet.last!.headers.getSetCookie(); await A.signIn(); const signed = A.last!.headers.getSetCookie(); await A.call('/session/end', {});
    expect([shown, signed, A.last!.headers.getSetCookie()]).toEqual([
      [expect.stringMatching(new RegExp(`^__Host-accounts=[\\w-]{43}; Path=/; Max-Age=7776000; ${flags}$`, 'u'))],
      [expect.stringMatching(new RegExp(`^__Host-accounts=[\\w-]{43}; Path=/; Max-Age=2592000; ${flags}$`, 'u'))], [`__Host-accounts=; Path=/; Max-Age=0; ${flags}`]]);
  });

  it('should say yes to nobody when the base or the sign-in fails, and say it in two words', async () => {
    const { home, agreement, A, a } = await families();
    expect(agreement(A.id, a)).toEqual(expect.any(String));
    home.base.close();
    expect(() => agreement(A.id, a)).toThrow(); expect(() => A.who).toThrow();
    expect([await said(A, '/family'), await said(A, '/session', {}), home.logs]).toEqual([[503, undefined, 'no-store'], [401, undefined, 'no-store'], ['request failed']]);
    expect((await A.signIn())).toBe(503);
  });

  it('should undo the whole act when one part of it fails', async () => {
    const { home, A, a } = await families(); const count = (): unknown => home.base.prepare('select count(*) as people from person').get(); const before = count();
    home.base.exec("create trigger broken before insert on may_play_with begin select raise(abort, 'no more room'); end");
    expect([(await A.call('/people/child', { nickname: [2, 2], code: A.code, declared: true }))[0], count()]).toEqual([503, before]);
    home.base.exec('drop trigger broken');
    expect(await A.addChild([2, 2])).not.toBe(''); expect(home.accounts.agreement(A.id, a)).toEqual(expect.any(String));
  });
});
