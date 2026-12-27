// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { enabled, fixtureDir, nodeJson, TSC_CASES, tsc } from './helpers.js';

// The packed bytes of the accounts, alone with their dependencies: two adults agree over the calls of the pages, then one says no.
const FIXTURE = 'pages-consumer';

const CONSUMER = `
import type { IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createAccounts, createStopList, eraseAgain, erasedIn, withdrawAll, type StopList, type Accounts, type AccountsOptions, type Base, type ChildRevision, type Contact, type Family, type Friend, type Member, type Nickname, type NoticeDecision, type ParentalTransactions, type Person } from '@sentropic/cluster-mesh/accounts';
declare const app: Omit<AccountsOptions, 'base' | 'changed'>;
declare const request: IncomingMessage;
const base: Base = new DatabaseSync(':memory:');
withdrawAll(base);
eraseAgain(base, erasedIn(base));
const accounts: Accounts = createAccounts({ ...app, base, changed: () => undefined });
const who: { readonly person: string; readonly session: string } | undefined = accounts.who(request);
const name: string | undefined = who && accounts.agreement(who.person, 'somebody');
const live: boolean = who !== undefined && accounts.isLive(who.session);
const parental: ParentalTransactions = accounts.parental;
const decision: NoticeDecision = { code: '4821', guardian: true, noticeVersion: 'terms' };
declare const target: ChildRevision;
const renewed = who && parental.acceptNotice(who.session, target, decision);
const usedRight: number | false | undefined = who && parental.useRight(who.session, target, 'progress', () => 42);
const stopList: StopList = createStopList({ signedIn: async () => undefined, isListed: () => false });
export const used: unknown[] = [name, live, renewed, usedRight, stopList.areTwo('one', 'two'), accounts.router.fetch(new Request('https://games.example/api/games/v1/me'))];
export type Answers = [Person, Contact, Family, Member, Friend, Nickname];
`;

const PROBE = `
import { DatabaseSync } from 'node:sqlite';
import { createAccounts } from '@sentropic/cluster-mesh/accounts';
const invited = new Set(); const code = '4821';
const accounts = createAccounts({ base: new DatabaseSync(':memory:'), path: '/v1', words: [9, 9], isInvited: (number) => invited.has(number), signedIn: async (request) => request.headers.get('x-adult') ?? undefined, mode: 'managed', cookieName: '__Host-play', childRights: ['progress'], noticeVersion: () => 'terms' });
async function visit(adult) {
  let cookie = '';
  const call = async (name, body) => {
    const headers = { cookie, 'content-type': 'application/json', 'x-adult': adult };
    const answer = await accounts.router.fetch(new Request('https://games.example/v1' + name, body ? { method: 'POST', body: JSON.stringify(body), headers } : { headers }));
    cookie = answer.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return answer.status === 200 ? answer.json() : answer.status;
  };
  await call('/session', {}); invited.add((await call('/family')).number); await call('/people/me', { nickname: [1, 2], code, declared: true });
  const { person: id, session } = accounts.who({ headers: { cookie } });
  return { call, id, session };
}
const [one, two] = [await visit('one'), await visit('two')];
const { digits } = await one.call('/connections/digits', { for: one.id });
const { back } = await two.call('/connections/accept', { for: two.id, digits, code });
const said = [typeof accounts.agreement(one.id, two.id)];
said.push(await one.call('/connections/confirm', { for: one.id, id: two.id, back, code }), typeof accounts.agreement(one.id, two.id));
said.push(await two.call('/connections/refuse', { for: two.id, id: one.id }), typeof accounts.agreement(one.id, two.id));
const payload = { code, nickname: [3, 4], guardian: true, noticeVersion: 'terms', declared: true };
const raw = await one.call('/people/child', payload);
const child = accounts.parental.confirmChild(one.session, payload, () => true, () => undefined);
const granted = accounts.parental.grant(one.session, child, 'progress', code, () => true);
const secret = accounts.parental.redeemDevice(granted, () => true);
const cookie = accounts.childCookie(secret).split(';')[0];
const player = accounts.who({ headers: { cookie } });
const result = accounts.parental.useRight(player.session, granted, 'progress', () => 'allowed');
const erased = await one.call('/people/erase', { id: child.childId, code });
console.log(JSON.stringify({ said, managed: [raw, cookie.startsWith('__Host-play='), result, erased, accounts.isLive(player.session)] }));
`;

describe.skipIf(!enabled)('packed candidate accounts consumer', () => {
  it('should hold and revoke an agreement and complete managed pairing in the installed package', () => {
    expect(nodeJson(fixtureDir(FIXTURE), PROBE)).toEqual({
      said: ['undefined', 204, 'string', 204, 'undefined'],
      managed: [404, true, 'allowed', 204, false],
    });
  });

  it.each(TSC_CASES)('should type-check in the consumer (%o)', (options) => {
    const run = tsc(fixtureDir(FIXTURE), 'accounts', CONSUMER, options);
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  });
});
