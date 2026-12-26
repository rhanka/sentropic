import { expect, it, vi } from 'vitest';
import { withdrawAll, type ChildRevision } from '../src/accounts/index.js';
import { Browser, Home, minutes } from './fixtures/accounts/homes.js';

const ready = () => true;
const record = () => undefined;
const off = { scores: false, stars: false };

async function twoFamilies() {
  const home = new Home();
  const a = await home.adult('subject-a', [1, 7], '4821');
  const b = await home.adult('subject-b', [5, 6], '7350');
  const parent = a.who!.session;
  const other = b.who!.session;
  const rights = home.accounts.parental;
  const decision = { guardian: true, noticeVersion: '1', nickname: [0, 10] as const, code: a.code };
  return { home, a, b, parent, other, rights, decision };
}

it('starts both families with zero grants and scopes each switch to its own child', async () => {
  const { home, a, b, parent, other, rights, decision } = await twoFamilies();
  const legacy = await a.addChild([3, 2]);
  const child = rights.confirmChild(parent, decision, ready, record) as ChildRevision;
  const sibling = rights.confirmChild(other, { ...decision, code: b.code }, ready, record) as ChildRevision;
  expect(rights.family(parent)?.children).toEqual(expect.arrayContaining([
    expect.objectContaining({ childId: legacy, revision: 1, rights: off, notices: [] }),
    expect.objectContaining({ ...child, rights: off }),
  ]));
  expect(rights.family(parent)?.children).toHaveLength(2);
  expect(rights.family(other)?.children).toEqual([expect.objectContaining({ ...sibling, rights: off })]);
  expect(home.accounts.agreement(a.id, legacy)).toBeUndefined();
  expect(home.accounts.agreement(child.childId, legacy)).toBeUndefined();
  expect(rights.grant(other, child, 'scores', b.code, ready)).toBe(false);
  expect(rights.withdraw(other, child.childId, 'all', record)).toBe(false);
  expect(rights.grant(parent, { childId: legacy, revision: 1 }, 'scores', a.code, ready)).toBe(false);

  const scores = rights.grant(parent, child, 'scores', a.code, ready) as ChildRevision;
  expect(scores).toMatchObject({ revision: 2, rights: { scores: true, stars: false } });
  expect(rights.grant(parent, child, 'stars', a.code, ready)).toBe('stale');
  const both = rights.grant(parent, scores, 'stars', a.code, ready) as ChildRevision;
  expect(both).toMatchObject({ revision: 3, rights: { scores: true, stars: true } });
  expect(rights.grant(other, sibling, 'stars', b.code, ready)).toMatchObject({ rights: { scores: false, stars: true } });

  const tablet = new Browser(home);
  const cookie = rights.redeemDevice(both, ready);
  expect(cookie).toEqual(expect.any(String));
  tablet.cookies.set('__Host-accounts', cookie as string);
  const session = tablet.who!.session;
  expect(rights.family(session)).toBeUndefined();
  expect(rights.child(session)).toMatchObject({ ...both, rights: { scores: true, stars: true } });
  const use = vi.fn(() => 'ok');
  expect(rights.useRight(session, both, 'scores', use)).toBe('ok');
  expect(rights.useRight(session, sibling, 'stars', use)).toBe(false);
  const stopped = rights.withdraw(parent, child.childId, 'scores', record) as ChildRevision;
  expect(stopped).toMatchObject({ revision: 4, rights: { scores: false, stars: true } });
  expect(rights.useRight(session, both, 'stars', use)).toBe(false);
  expect(rights.useRight(session, stopped, 'scores', use)).toBe(false);
  expect(rights.useRight(session, stopped, 'stars', use)).toBe('ok');
  expect(rights.withdraw(parent, child.childId, 'stars', record)).toMatchObject({ revision: 5, rights: off });
  expect(rights.family(other)?.children[0]?.rights).toEqual({ scores: false, stars: true });
  const otherBoth = rights.grant(other, { ...sibling, revision: 2 }, 'scores', b.code, ready);
  expect(otherBoth).toMatchObject({ rights: { scores: true, stars: true } });
  expect(rights.withdraw(other, sibling.childId, 'stars', record)).toMatchObject({ rights: { scores: true, stars: false } });
  expect(use).toHaveBeenCalledTimes(2);
});

it('commits confirmation and one-use approval with the host state, and withdraws while admission is closed', async () => {
  const { home, a, parent, rights, decision } = await twoFamilies();
  home.base.exec('create table request (tag text); insert into request values (\'claim\')');
  const spend = (tag: string) => Number(home.base.prepare('delete from request where tag = ?').run(tag).changes) === 1;
  const claim = vi.fn((parentId: string) => parentId === a.id && spend('claim'));
  const issue = vi.fn((_child: ChildRevision, _time: number) => {
    home.base.exec("insert into request values ('approval')");
    return undefined;
  });
  expect(rights.confirmChild(parent, { ...decision, guardian: false }, claim, issue)).toBe(false);
  expect(rights.confirmChild(parent, { ...decision, noticeVersion: 'old' }, claim, issue)).toBe(false);
  expect(claim).not.toHaveBeenCalled();
  expect(() => rights.confirmChild(parent, decision, claim, () => { throw new Error('disk'); })).toThrow('disk');
  expect(rights.family(parent)?.children).toEqual([]);
  const child = rights.confirmChild(parent, decision, claim, issue) as ChildRevision;
  const acceptedAt = issue.mock.calls[0]?.[1];
  expect(acceptedAt).toEqual(expect.any(Number));
  expect(rights.family(parent)?.children[0]?.notices).toEqual([{ version: '1', revision: 1, acceptedAt }]);
  expect(rights.confirmChild(parent, decision, claim, issue)).toBe(false);
  const redeem = () => spend('approval');
  const secret = rights.redeemDevice(child, redeem);
  expect(secret).toEqual(expect.any(String));
  expect(rights.redeemDevice(child, redeem)).toBe(false);
  const tablet = new Browser(home);
  tablet.cookies.set('__Host-accounts', secret as string);
  const session = tablet.who!.session;

  const { number } = await a.family();
  home.invited.delete(number);
  const stopped = rights.withdraw(parent, child.childId, 'all', record) as ChildRevision;
  expect(stopped).toMatchObject({ revision: 2, state: 'suspended', rights: off });
  expect(home.accounts.isLive(session)).toBe(false);
  expect(rights.redeemDevice(child, ready)).toBe(false);
  expect(rights.resume(parent, stopped, decision, ready)).toBe(false);
  home.invited.add(number);
  home.shift += minutes;
  home.noticeVersion = '2';
  expect(rights.resume(parent, stopped, decision, ready)).toBe(false);
  const resumed = rights.resume(parent, stopped, { ...decision, noticeVersion: '2' }, ready) as ChildRevision;
  expect(resumed).toMatchObject({ revision: 3, state: 'active', rights: off });
  expect(rights.approveDevice(parent, resumed.childId, a.code, ready)).toBe(true);
  expect(rights.family(parent)?.children[0]?.notices).toMatchObject([{ version: '2', revision: 3 }, { version: '1', revision: 1 }]);
  const granted = rights.grant(parent, resumed, 'scores', a.code, ready) as ChildRevision;
  expect(() => rights.withdraw(parent, resumed.childId, 'scores', () => { throw new Error('journal'); })).toThrow('journal');
  expect(rights.family(parent)?.children[0]).toMatchObject({ revision: 4, rights: { scores: true, stars: false } });
  expect(rights.detach(parent, resumed.childId, record)).toMatchObject({ revision: 5, rights: { scores: true, stars: false } });
  expect(rights.redeemDevice(granted, ready)).toBe(false);
  withdrawAll(home.base);
  await a.signIn();
  expect(rights.family(a.who!.session)?.children[0]).toMatchObject({ revision: 6, rights: off, devices: 0 });
});
