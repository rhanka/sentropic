// SPDX-License-Identifier: Apache-2.0

// Made-up people with their browsers, over the calls of the pages. Nobody here exists, and no name is needed: a person is two words of a closed list.
import type { IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createAccounts, type Accounts, type AccountsOptions, type Family, type Friend, type Nickname } from '../../../src/accounts/index.js';

const path = '/api/games/v1';
export const minutes = 60_000;

/** What a page can do: its calls carry the cookies of its browser, which it cannot read. */
export class Browser {
  readonly cookies = new Map<string, string>();
  /** The answers of the last call, for what the page never sees. */
  last?: Response;
  constructor(readonly home: Home) {}
  get cookie(): string { return [...this.cookies].map((pair) => pair.join('=')).join('; '); }
  async call(name: string, body?: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }): Promise<[number, unknown]> {
    const init = body === undefined ? {} : { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) };
    this.last = await this.home.accounts.router.fetch(new Request(`https://games.example${path}${name}`, { ...init, headers: { ...headers, cookie: this.cookie } }));
    for (const set of this.last.headers.getSetCookie()) {
      const [, key, value] = /^([^=]+)=([^;]*)/.exec(set)!;
      if (value === '') this.cookies.delete(key!); else this.cookies.set(key!, value!);
    }
    const said = await this.last.text();
    return [this.last.status, said === '' ? undefined : JSON.parse(said)];
  }
  /** As the service of the app asks, for a connection of this browser. */
  get who(): ReturnType<Accounts['who']> { return this.home.accounts.who({ headers: { cookie: this.cookie } } as IncomingMessage); }
}

/** An adult with their own phone. */
export class Adult extends Browser {
  constructor(home: Home, readonly subject: string, readonly code: string) { super(home); this.cookies.set('site', subject); }
  id = '';
  async signIn(): Promise<number> { this.cookies.set('site', this.subject); const [status] = await this.call('/session', {}); this.cookies.delete('site'); return status; }
  async forgot(subject = this.subject): Promise<number> {
    this.cookies.set('site', subject);
    try { return (await this.call('/people/forgot', {}))[0]; }
    finally { this.cookies.delete('site'); }
  }
  async family(): Promise<Family> { return (await this.call('/family'))[1] as Family; }
  async friends(id: string): Promise<readonly Friend[]> { return (await this.family()).people.find((one) => one.id === id)!.friends; }
  async addChild(nickname: Nickname, code = this.code): Promise<string> { return ((await this.call('/people/child', { nickname, code, declared: true }))[1] as { id: string } | undefined)?.id ?? ''; }
  /** The first adult reads six digits, for themselves or for a child. */
  async digits(who: string): Promise<string> { return ((await this.call('/connections/digits', { for: who }))[1] as { digits: string } | undefined)?.digits ?? ''; }
  async accept(who: string, digits: string, code = this.code): Promise<{ id: string; back?: number } | undefined> { return (await this.call('/connections/accept', { for: who, digits, code }))[1] as { id: string; back?: number } | undefined; }
  async confirm(who: string, id: string, back: number | undefined, code = this.code): Promise<number> { return (await this.call('/connections/confirm', { for: who, id, back, code }))[0]; }
  async refuse(who: string, id: string): Promise<number> { return (await this.call('/connections/refuse', { for: who, id }))[0]; }
  async attach(child: string, digits: string, code = this.code): Promise<number> { return (await this.call('/devices/attach', { for: child, digits, code }))[0]; }
  async detach(child: string): Promise<number> { return (await this.call('/devices/detach', { for: child }))[0]; }
}

/** The accounts of one app, with the list of its owner and a clock that a test moves. */
export class Home {
  readonly invited = new Set<string>();
  readonly logs: string[] = [];
  shift = 0;
  noticeVersion = '1';
  /** What the app does after each write. */
  changed: () => void = () => undefined;
  /** While the app is closed, and what it hears then. */
  onlyKnown: () => boolean = () => false;
  letIn: (person: string) => void = () => undefined;
  readonly accounts: Accounts;
  constructor(readonly base = new DatabaseSync(':memory:'), invited: Iterable<string> = [], options: Partial<AccountsOptions> = {}) {
    for (const number of invited) this.invited.add(number);
    this.accounts = createAccounts({
      base, path, words: [24, 20], isInvited: (number) => this.invited.has(number), changed: () => { this.changed(); }, log: (message) => { this.logs.push(message); },
      onlyKnown: () => this.onlyKnown(), letIn: (person) => { this.letIn(person); },
      signedIn: (request) => Promise.resolve(/(?:^|; )site=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1]), now: () => Date.now() + this.shift,
      noticeVersion: () => this.noticeVersion, childRights: ['scores', 'stars'], allowDeviceRequest: () => true, ...options,
    });
  }
  /** An adult after the first visit: signed in, invited by the owner, with a nickname and a parent's code. */
  async adult(subject: string, nickname: Nickname, code: string): Promise<Adult> {
    const adult = new Adult(this, subject, code);
    await adult.signIn();
    this.invited.add((await adult.family()).number);
    await adult.call('/people/me', { nickname, code, declared: true });
    adult.id = adult.who?.person ?? '';
    return adult;
  }
  /** A tablet that shows six digits, and becomes the one of this child. */
  async tablet(adult: Adult, child: string): Promise<Browser> {
    const tablet = new Browser(this);
    const [, shown] = await tablet.call('/devices', {});
    await adult.attach(child, (shown as { digits: string }).digits);
    return tablet;
  }
  /** Six digits one way, two digits back. */
  async agree(one: Adult, who: string, two: Adult, other: string): Promise<string | undefined> {
    const said = await two.accept(other, await one.digits(who));
    await one.confirm(who, other, said?.back ?? 0);
    return this.accounts.agreement(who, other);
  }
}

/** Two families that know each other, and a third one: X is invited too, and gives their child the nickname of B's child. */
export async function families(home = new Home()) {
  const [A, B, X] = [await home.adult('sign-in-a', [1, 7], '4821'), await home.adult('sign-in-b', [5, 6], '7350'), await home.adult('sign-in-x', [4, 14], '9162')] as const;
  const [a, b, x] = [await A.addChild([0, 10]), await B.addChild([7, 6]), await X.addChild([7, 6])] as const;
  return { home, agreement: home.accounts.agreement, A, B, X, a, b, x };
}
