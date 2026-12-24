import { describe, expect, it } from 'vitest';
import type { Family } from '../src/accounts/index.js';
import { Adult, Browser, families, Home } from './fixtures/accounts/homes.js';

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
