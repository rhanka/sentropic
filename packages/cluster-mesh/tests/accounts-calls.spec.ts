import { describe, expect, it, vi } from 'vitest';
import { createAccounts, eraseAgain, type Nickname } from '../src/accounts/index.js';
import { Adult, Browser, families, Home } from './fixtures/accounts/homes.js';

/** The next numbers for the list of the owner, in place of chance. */
const next = vi.hoisted(() => [] as number[]);
vi.mock('node:crypto', async (load) => {
  const real = await load<typeof import('node:crypto')>();
  return { ...real, default: real, randomInt: (from: number, to?: number) => (to === undefined ? real.randomInt(from) : (to === 1_000_000_000 ? next.shift() : undefined) ?? real.randomInt(from, to)) };
});

/** The calls that take something. */
const withParts = ['/devices/attach', '/devices/detach', '/people/me', '/people/child', '/people/erase', '/connections/cancel', '/connections/digits', '/connections/accept', '/connections/confirm', '/connections/refuse'];

describe('accounts: the first visit', () => {
  it('should give a number to an adult whom nobody has invited, and nothing else', async () => {
    const home = new Home(); const adult = new Adult(home, 'sign-in-n', '4821');
    expect([await adult.signIn(), adult.who, (await adult.call('/me'))[0], (await adult.call('/friends'))[1]]).toEqual([204, undefined, 404, []]);
    const family = await adult.family();
    expect(family).toEqual({ number: expect.stringMatching(/^[1-9]\d{8}$/u), invited: false, ready: false, locked: false, again: false, people: [] });
    const visit = { nickname: [1, 7], code: '4821', declared: true };
    expect((await adult.call('/people/me', visit))[0]).toBe(404);
    await adult.signIn(); expect((await adult.family()).number).toBe(family.number); // the same person, the same number
    home.invited.add(family.number);
    for (const wrong of [{ ...visit, declared: undefined }, { ...visit, nickname: 'Max' }, { ...visit, nickname: [24, 0] }, { ...visit, nickname: [0, 20] }, { ...visit, nickname: [0.5, 1] }, { ...visit, nickname: [1, 7, 2] }]) expect((await adult.call('/people/me', wrong))[0]).toBe(404);
    expect((await adult.call('/people/me', visit))[0]).toBe(204);
    expect((await adult.call('/me'))[1]).toEqual({ id: adult.who!.person, nickname: [1, 7], kind: 'adult' });
    expect((await adult.call('/people/child', { nickname: [0, 0], code: '4821' }))[0]).toBe(404); // « I am their parent or guardian » is not ticked
  });

  it('should never draw a number that somebody has, nor one that is still in the list: nobody can look for a yes', async () => {
    const { home, A } = await families(); home.invited.add('222222222'); // of a family that is gone
    const [first, adult] = [new Adult(home, 'sign-in-m', '4821'), new Adult(home, 'sign-in-n', '4821')]; await first.signIn(); // the owner has not said yes to them
    next.push(Number((await first.family()).number), 222_222_222, 333_333_333); expect(await adult.signIn()).toBe(204);
    expect([(await adult.family()).number, next]).toEqual(['333333333', []]);
    next.push(222_222_222, 444_444_444); expect((await A.call('/people/forgot', {}))[0]).toBe(204); await A.signIn(); expect((await A.family()).number).toBe('444444444');
    home.invited.has = () => true; expect(await new Adult(home, 'sign-in-o', '4821').signIn()).toBe(204); // a list that says yes to everybody stops nobody
  });

  it('should forget at once an adult who leaves before the end of it, and the others when their session is too old', async () => {
    const home = new Home(); const people = (): unknown => home.base.prepare('select count(*) as people from person').get(); const adult = new Adult(home, 'sign-in-n', '4821'); await adult.signIn();
    expect([people(), (await adult.call('/people/forgot', {}))[0], (await adult.call('/session/end', {}))[0], people()]).toEqual([{ people: 1 }, 404, 204, { people: 0 }]); // there is no code to forget
    await adult.signIn(); home.shift += 31 * 86_400_000; await new Adult(home, 'sign-in-m', '4821').signIn(); expect(people()).toEqual({ people: 1 });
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
    expect([(await adult.call('/session/end', '', {}))[0], adult.cookies.size, (await adult.call('/family'))[0]]).toEqual([204, 0, 401]); // without JSON too
    adult.cookies.set('__Host-accounts', before!); expect([(await adult.call('/session/end', '', {}))[0], adult.cookies.size]).toEqual([401, 0]);
  });
});

describe('accounts: while the app lets in only whoever is known', () => {
  const closed = async () => { const all = await families(); const heard: string[] = []; all.home.onlyKnown = () => true; all.home.letIn = (person) => { heard.push(person); }; return { ...all, heard }; };
  /** Everything in the base, to see that nothing has moved. */
  const allOf = (home: Home): string => JSON.stringify(['person', 'may_play_with', 'session', 'withdrawn', 'erased'].map((table) => home.base.prepare(`select * from ${table}`).all()));
  const headersOf = (who: Browser): string[] => { const all: string[] = []; who.last!.headers.forEach((value, key) => { all.push(`${key}: ${value}`); }); return all; };
  const devices = async (adult: Adult) => (await adult.family()).people.map((one) => one.devices);

  it('should let in an adult who is known, tell the app who, and create nobody: they can say no and erase', async () => {
    const { home, heard, A, B, X, a, b } = await closed(); home.onlyKnown = () => false; const name = await home.agree(A, a, B, b); const tablet = await home.tablet(A, a);
    await A.signIn(); expect([heard, await devices(A), home.accounts.agreement(a, b)]).toEqual([[], [1, 1], name]); // the app is open: it hears nothing
    home.onlyKnown = () => true; const people = home.base.prepare('select id from person').all(); const phone = new Adult(home, 'sign-in-a', A.code);
    expect([await phone.signIn(), heard, await devices(phone), home.base.prepare('select id from person').all()]).toEqual([204, [A.id], [2, 1], people]);
    tablet.cookies.set('site', 'sign-in-a'); expect([(await tablet.call('/session', {}))[0], tablet.who?.person, await devices(A)]).toEqual([204, A.id, [3, 0]]); // on the tablet of the child: it is theirs now, and no device of the child comes
    expect([(await phone.call('/connections/refuse', { for: a, id: b }))[0], home.accounts.agreement(a, b), (await phone.call('/people/erase', { id: a, code: A.code }))[0]]).toEqual([204, undefined, 204]);
    home.invited.clear(); expect([await X.signIn(), heard]).toEqual([204, [A.id, A.id, X.id]]); // also when the owner has closed the family
  });

  it('should give one answer to a stranger, to whoever was erased or has forgotten their code, and before the end of the first visit, and write nothing', async () => {
    const { home, heard, A, B, X, a, b } = await closed(); home.onlyKnown = () => false; const tablet = await home.tablet(A, a); await A.accept(a, await B.digits(b)); const early = new Adult(home, 'sign-in-early', '4821'); await early.signIn();
    expect([(await X.call('/people/erase', { id: X.id, code: X.code }))[0], (await B.call('/people/forgot', {}))[0]]).toEqual([204, 204]); home.onlyKnown = () => true;
    home.shift += 660_000; const before = allOf(home); let changes = 0; home.changed = () => { changes += 1; };
    for (const subject of ['sign-in-n', 'sign-in-x', 'sign-in-early', 'sign-in-b']) {
      const phone = new Adult(home, subject, '4821'); expect([subject, await phone.signIn(), headersOf(phone)]).toEqual([subject, 404, ['cache-control: no-store']]);
    }
    tablet.cookies.set('site', 'sign-in-n'); expect([(await tablet.call('/session', {}))[0], tablet.who?.person]).toEqual([404, a]); // the device stays whose it was
    expect([heard, changes, allOf(home) === before, home.logs]).toEqual([[], 0, true, []]); // not even an exchange that is over goes away
    home.onlyKnown = () => false; expect(await new Adult(home, 'sign-in-n', '4821').signIn()).toBe(204);
  });

  /** The four calls that make a person or open the device of a child, each with what it needs, and what they would add. The app is open until a test closes it. */
  const newcomers = async () => {
    const all = await closed(); const { home, A, a } = all; home.onlyKnown = () => false; const early = new Adult(home, 'sign-in-early', '4821'); await early.signIn(); home.invited.add((await early.family()).number);
    const { digits } = (await new Browser(home).call('/devices', {}))[1] as { digits: string }; const visit = { nickname: [3, 3], code: '4821', declared: true }; const device = new Browser(home);
    const opening = async () => [await device.call('/devices', {}), await A.call('/devices/attach', { for: a, digits, code: A.code }), await early.call('/people/me', visit), await A.call('/people/child', visit)].map(([status]) => status);
    const there = () => ['select id, nickname from person', "select s.id from session as s join person as p on p.id = s.person where p.kind = 'child'"].flatMap((sql) => home.base.prepare(sql).all()).map((row) => JSON.stringify(row));
    return { ...all, digits, device, opening, there };
  };

  it('should create nobody and open no device of a child, whatever the call, and take the same calls once the app is open again', async () => {
    const { home, A, B, X, a, b, digits, device, opening, there } = await newcomers(); await home.tablet(B, b);
    home.onlyKnown = () => true; const before = there(); const { router } = home.accounts; const asked = vi.spyOn(router, 'fetch'); expect([await opening(), device.cookies.size, there()]).toEqual([[404, 404, 404, 404], 0, before]);
    for (let i = 0; i < 5; i += 1) await A.call('/devices/attach', { for: a, digits, code: '0000' });
    // Every other call that writes, with what it needs.
    await new Adult(home, 'sign-in-n', '4821').signIn(); await home.agree(A, a, B, b); await A.refuse(a, b); await A.call('/connections', { nickname: [1, 1] }); await A.call('/connections/cancel', { id: 'wish-1-1' });
    await B.detach(b); await B.call('/people/erase', { id: b, code: B.code }); await X.call('/people/forgot', {}); await B.call('/session/end', {}); expect(there().filter((row) => !before.includes(row))).toEqual([]);
    const posts = asked.mock.calls.filter(([{ method }]) => method === 'POST').map(([{ url }]) => new URL(url).pathname); expect([...new Set(posts)].sort()).toEqual(router.routes.filter(({ method }) => method === 'POST').map(({ path }) => path).sort());
    home.onlyKnown = () => false; expect(await opening()).toEqual([200, 204, 204, 200]); // the six digits of before, and no wrong try
  });

  it('should do nothing on these calls when the app cannot say whether it is closed', async () => {
    const { home, device, opening, there } = await newcomers(); const before = there(); home.onlyKnown = () => { throw new Error('nobody knows'); };
    expect([await opening(), device.cookies.size, there(), home.logs]).toEqual([[503, 503, 503, 503], 0, before, Array(4).fill('request failed')]);
    home.onlyKnown = () => false; expect(await opening()).toEqual([200, 204, 204, 200]); // nothing was used up
  });

  it('should ask in the same go as the sign-in: an app that closes, or an erasure, while the sign-in is on its way', async () => {
    const { home, X } = await closed(); let isClosed = false; const asked: boolean[] = []; home.onlyKnown = () => { asked.push(home.base.isTransaction); return isClosed; };
    const [stranger, erased] = [new Adult(home, 'sign-in-n', '4821').signIn(), X.signIn()]; isClosed = true; eraseAgain(home.base, [X.id]);
    expect([await stranger, await erased, asked, home.base.prepare("select id from person where kind = 'adult'").all().length]).toEqual([404, 404, [true, true], 2]);
  });

  it('should let in nobody when the app cannot say, or cannot keep what it writes with the sign-in', async () => {
    const { home, A } = await closed(); home.base.exec('create table seen (person text)'); const seen = () => home.base.prepare('select person from seen').all(); const before = allOf(home); let isBroken = true;
    home.letIn = (person) => { home.base.prepare('insert into seen values (?)').run(person); if (isBroken) throw new Error('no more room'); };
    expect([await A.signIn(), allOf(home) === before, seen(), home.logs]).toEqual([503, true, [], ['request failed']]);
    isBroken = false; expect([await A.signIn(), seen()]).toEqual([204, [{ person: A.id }]]); const after = allOf(home);
    home.onlyKnown = () => { throw new Error('nobody knows'); }; expect([await A.signIn(), await new Adult(home, 'sign-in-n', '4821').signIn(), allOf(home) === after]).toEqual([503, 503, true]);
  });

  it('should let in everybody in an app that does not ask for this', async () => {
    const { router } = createAccounts({ base: new Home().base, path: '/v1', words: [1, 1], isInvited: () => false, signedIn: async () => 'sign-in-n' });
    expect((await router.fetch(new Request('https://games.example/v1/session', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }))).status).toBe(204);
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
    for (const secret of ['park', 'Made', 'sign-in', '"4821', '4821"', A.cookies.get('__Host-accounts')!, tablet.cookies.get('__Host-accounts')!]) expect(all).not.toContain(secret);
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
    await A.accept(a, await A.digits(A.id));
    expect(agreement(A.id, a)).toEqual(expect.any(String));
    home.base.close();
    expect(() => agreement(A.id, a)).toThrow(); expect(() => A.who).toThrow();
    expect([await said(A, '/family'), await said(A, '/session', {}), home.logs]).toEqual([[503, undefined, 'no-store'], [401, undefined, 'no-store'], ['request failed']]);
    expect((await A.signIn())).toBe(503);
  });

  it('should undo the whole act when one part of it fails', async () => {
    const { home, A, a } = await families(); const count = (): unknown => home.base.prepare('select count(*) as people from person').get(); const before = count();
    home.base.exec("create trigger broken before insert on child_rights begin select raise(abort, 'no more room'); end");
    expect([(await A.call('/people/child', { nickname: [2, 2], code: A.code, declared: true }))[0], count()]).toEqual([503, before]);
    home.base.exec('drop trigger broken');
    expect(await A.addChild([2, 2])).not.toBe(''); expect(home.accounts.agreement(A.id, a)).toBeUndefined();
  });
});
