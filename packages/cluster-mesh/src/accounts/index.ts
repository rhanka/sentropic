// SPDX-License-Identifier: Apache-2.0

import type { IncomingMessage } from 'node:http';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createRules, limits, shown, type Row } from './rules.js';
import type { ChildRight } from './child-rights.js';
import type { ParentalTransactions } from './parental-transactions.js';
import type { Base } from './tables.js';

export type { Contact, Family, Friend, Member, Nickname, Person } from './rules.js';
export type { ChildRevision, ChildRight, ChildState, ChildStatus, NoticeAcceptance } from './child-rights.js';
export type { NoticeDecision, ParentalChild, ParentalFamily, ParentalTransactions } from './parental-transactions.js';
export { createStopList, type StopList, type StopListOptions } from './stop-list.js';
export { eraseAgain, erasedIn, withdrawAll, type Base } from './tables.js';

/** What an app asks of the accounts at each round. All of it answers at once, from the base, and throws if the base fails: nobody has said yes. */
export interface Accounts {
  /** The calls of the pages, under `path`. */
  readonly router: Hono;
  /** Server-only transactions for a host that owns the parental flow. Use managed mode when mounting its router. */
  readonly parental: ParentalTransactions;
  /** Formats a managed child cookie from the secret returned by redeemDevice. */
  childCookie(secret: string): string;
  /** Who holds this device, adult or child, from its cookie alone. A session is one device that somebody has opened. */
  who(request: IncomingMessage): { readonly person: string; readonly session: string } | undefined;
  /** The name of the agreement in force between two people: a yes on each side. After a no and two new yes, it is another name. */
  agreement(one: string, two: string): string | undefined;
  /** False once detached or signed out. */
  isLive(session: string): boolean;
}

export interface AccountsOptions {
  /** A base of the app alone, already open. */
  readonly base: Base;
  /** Where the app mounts the router, `/api/games/v1` for instance. */
  readonly path: string;
  /** Managed mode leaves out child creation and the raw device flow. Default: router. */
  readonly mode?: 'router' | 'managed';
  /** Complete __Host- cookie name, unique per accounts instance on an origin. */
  readonly cookieName?: string;
  /** Gate raw anonymous pairing requests using a trusted source or upstream rate limiter. Without a gate, issuance is closed. */
  readonly allowDeviceRequest?: (request: Request) => boolean | Promise<boolean>;
  /** The application's enabled right names. The name 'all' is reserved. Defaults to no rights. */
  readonly childRights?: readonly ChildRight[];
  /** How many words each of the two lists of the app has. A nickname is one place in each of them. */
  readonly words: readonly [number, number];
  /** The opaque id of the adult who has just signed in, from the cookie of the sign-in. `undefined`: nobody. It should live five minutes at most: the session of this module takes its place. `createStopList` needs a stricter one. */
  readonly signedIn: (request: Request) => Promise<string | undefined>;
  /** The list of the owner, kept outside the base. It is read at each question: a number that leaves it closes the whole family. */
  readonly isInvited: (number: string) => boolean;
  /** While closed, only established adults sign in. Child creation, pairing and useRight are refused. A thrown error refuses the operation. */
  readonly onlyKnown?: () => boolean;
  /** The id of each adult who comes in then, in the same transaction: what the app writes in this base is there with the sign-in, or not at all. No `begin` of its own. If it throws, nobody comes in. */
  readonly letIn?: (person: string) => void;
  /** After each write and before its answer, so that the app looks at its rounds and copies the base. */
  readonly changed?: () => void;
  /** Clean host data or journal erasure for all affected IDs in the same SQLite transaction. A throw rolls everything back. */
  readonly onErase?: (ids: readonly string[]) => undefined;
  /** Clear host approvals and journal recovery for the affected family IDs in the same SQLite transaction. A throw rolls everything back. */
  readonly onRecovery?: (ids: readonly string[]) => undefined;
  /** Fixed words: never a person, a number or a code. */
  readonly log?: (message: string) => void;
  /** For tests. A clock that goes back makes a session and six digits live longer. */
  readonly now?: () => number;
  /** Current notice version. Child data grants and managed approvals require a configured version. */
  readonly noticeVersion?: () => string | undefined;
}

type Body = Readonly<Record<string, unknown>>;
/** `true`: done. A value: done, and this is the answer. Anything else is refused, always in the same way. */
type Answer = object | boolean | undefined;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Families for an app where children play: an adult answers for each child, and two people play together only while one agreement holds between them. It runs
 * in the program of the app, on its base. No e-mail, no name, no birth date and no text that somebody wrote is ever kept.
 */
export function createAccounts(options: AccountsOptions): Accounts {
  const { base, path, words, signedIn, isInvited, onlyKnown = () => false, letIn = () => undefined, changed = () => undefined,
    onErase = () => undefined, onRecovery = () => undefined, log = () => undefined, now = Date.now,
    mode = 'router', cookieName = '__Host-accounts', childRights = [], allowDeviceRequest = () => false } = options;
  if (!/^__Host-[A-Za-z0-9_-]+$/.test(cookieName)) throw new Error('Accounts: invalid cookie name');
  if (!childRights.every((right) => /^[a-zA-Z0-9_-]+$/.test(right) && right !== 'all')) throw new Error('Accounts: invalid child right');
  const cookiePattern = new RegExp(`(?:^|;\\s*)${cookieName}=([\\w-]{43})(?:;|$)`);
  const secretIn = (cookies: string | null | undefined): string | undefined => cookiePattern.exec(cookies ?? '')?.[1];
  const cookie = (secret: string, ms: number): string => `${cookieName}=${secret}; Path=/; Max-Age=${ms / 1_000}; HttpOnly; Secure; SameSite=Strict`;
  const rules = createRules({ base, words, isInvited, onlyKnown, letIn, changed, onErase, onRecovery, log, now,
    configuredRights: childRights, noticeVersion: options.noticeVersion ?? (() => undefined) });
  const router = new Hono().basePath(path);
  const held = (c: Context): string | undefined => secretIn(c.req.header('cookie'));

  router.use(async (c, next) => { await next(); c.header('cache-control', 'no-store'); });
  router.use(bodyLimit({ maxSize: 1_024, onError: (c) => c.body(null, 413) }));
  router.onError((_error, c) => { log('request failed'); return c.body(null, 503); });
  router.notFound((c) => c.body(null, 404));

  /** A page of another site cannot send this type without asking first, and nobody answers it. */
  const bodyOf = async (c: Context): Promise<Body | undefined> => {
    const body: unknown = c.req.header('content-type')?.startsWith('application/json') ? await c.req.json().catch(() => undefined) : undefined;
    return typeof body === 'object' && body !== null ? (body as Body) : undefined;
  };
  const reply = (c: Context, answer: Answer): Response => {
    if (!answer) return c.body(null, 404);
    return answer === true ? c.body(null, 204) : c.json(answer);
  };
  /** The session is read after the body: from there, the whole act happens in one turn. */
  const act = (c: Context, does: (person: Row, session: string) => Answer): Response => {
    const session = rules.session(held(c));
    return session ? reply(c, does(session.person, session.id)) : c.body(null, 401);
  };
  const get = (name: string, does: (person: Row) => Answer) => router.get(name, (c) => act(c, does));
  const post = (name: string, does: (person: Row, body: Body, session: string) => Answer) =>
    router.post(name, async (c) => { const body = await bodyOf(c); return act(c, (person, session) => body && does(person, body, session)); });
  const adult = (name: string, does: (adult: Row, body: Body) => Answer) => post(name, (person, body) => person.kind === 'adult' && does(person, body));

  // For everyone.
  get('/me', shown);
  get('/friends', rules.friends);
  /** The answer never says whether somebody has this nickname. */
  post('/connections', (person, { nickname }) => { rules.wish(person, nickname); return true; });
  /** Takes back a request, or removes a friend: their round ends. */
  post('/connections/cancel', (person, { id }) => rules.unwish(person, text(id)) || rules.refuse(person, person.id, text(id)));

  // The devices.
  router.post('/session', async (c) => {
    const subject = (await bodyOf(c)) && (await signedIn(c.req.raw));
    if (!subject) return c.body(null, 401);
    const secret = rules.signIn(subject, rules.session(held(c))?.id);
    if (secret) c.header('set-cookie', cookie(secret, limits.adult));
    return reply(c, secret !== undefined);
  });
  /** Whatever the page sends, or whoever holds the device: the cookie goes. */
  router.post('/session/end', (c) => {
    c.header('set-cookie', cookie('', 0));
    return act(c, (_person, session) => rules.signOut(session));
  });
  if (mode === 'router') {
    router.post('/devices', async (c) => {
      if (!(await bodyOf(c))) return reply(c, false);
      if (!await allowDeviceRequest(c.req.raw)) return c.body(null, 429);
      const device = !rules.session(held(c)) && rules.showDevice(held(c));
      if (!device) return reply(c, false);
      c.header('set-cookie', cookie(device.secret, limits.child));
      return c.json({ digits: device.digits, until: device.until });
    });
    adult('/devices/attach', (own, { for: child, digits, code }) => rules.attach(own, code, digits, text(child)));
    adult('/devices/detach', (own, { for: id }) => rules.detach(own, text(id)));
    adult('/people/child', (own, { nickname, code, declared }) => (declared === true ? rules.addChild(own, code, nickname) : undefined));
  }

  // The family.
  get('/family', (person) => person.kind === 'adult' && rules.family(person));
  adult('/people/me', (own, { nickname, code, declared }) => declared === true && rules.enter(own, nickname, code));
  adult('/people/erase', (own, { id, code }) => rules.erase(own, code, text(id)));
  router.post('/people/forgot', async (c) => {
    const subject = (await bodyOf(c)) && (await signedIn(c.req.raw));
    return act(c, (person) => person.kind === 'adult' && rules.forget(person, subject));
  });

  // The two adults: six digits one way, two digits back.
  adult('/connections/digits', (own, { for: who }) => rules.giveDigits(own, text(who)));
  adult('/connections/accept', (own, { for: who, digits, code }) => rules.accept(own, code, digits, text(who)));
  adult('/connections/confirm', (own, { for: who, id, back, code }) => rules.confirm(own, code, text(who), text(id), back));
  adult('/connections/refuse', (own, { for: who, id }) => rules.refuse(own, text(who), text(id)));

  return {
    router,
    childCookie(secret) {
      if (!/^[\w-]{43}$/.test(secret)) throw new Error('Accounts: invalid child cookie secret');
      return cookie(secret, limits.child);
    },
    who(request) {
      const session = rules.session(secretIn(request.headers.cookie));
      return session && shown(session.person) && { person: session.person.id, session: session.id };
    },
    agreement: rules.agreement,
    isLive: rules.isLive,
    parental: rules.parental,
  };
}
