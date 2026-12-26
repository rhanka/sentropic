import type { IncomingMessage } from 'node:http';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createRules, limits, shown, type Row } from './rules.js';
import type { createParentalTransactions } from './parental-transactions.js';
import type { Base } from './tables.js';

export type { Contact, Family, Friend, Member, Nickname, Person } from './rules.js';
export type { ChildRevision, ChildRight, ChildState, NoticeAcceptance } from './child-rights.js';
export { createStopList, type StopList, type StopListOptions } from './stop-list.js';
export { eraseAgain, erasedIn, withdrawAll, type Base } from './tables.js';

/** What an app asks of the accounts at each round. All of it answers at once, from the base, and throws if the base fails: nobody has said yes. */
export interface Accounts {
  /** The calls of the pages, under `path`. */
  readonly router: Hono;
  /** Server-only transactions for a host that owns the parental flow and keeps the raw accounts router private. */
  readonly parental: ReturnType<typeof createParentalTransactions>;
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
  /** How many words each of the two lists of the app has. A nickname is one place in each of them. */
  readonly words: readonly [number, number];
  /** The opaque id of the adult who has just signed in, from the cookie of the sign-in. `undefined`: nobody. It should live five minutes at most: the session of this module takes its place. `createStopList` needs a stricter one. */
  readonly signedIn: (request: Request) => Promise<string | undefined>;
  /** The list of the owner, kept outside the base. It is read at each question: a number that leaves it closes the whole family. */
  readonly isInvited: (number: string) => boolean;
  /** While the app is closed: only an adult whose first visit is over signs in and, whatever the call, no person is created and no device of a child is opened. It is asked in the transaction of each sign-in, and in the turn of the other calls; if it throws, nothing is done. */
  readonly onlyKnown?: () => boolean;
  /** The id of each adult who comes in then, in the same transaction: what the app writes in this base is there with the sign-in, or not at all. No `begin` of its own. If it throws, nobody comes in. */
  readonly letIn?: (person: string) => void;
  /** After each write and before its answer, so that the app looks at its rounds and copies the base. */
  readonly changed?: () => void;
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

const cookieName = '__Host-accounts';
const secretIn = (cookies: string | null | undefined): string | undefined => new RegExp(`(?:^|;\\s*)${cookieName}=([\\w-]{43})(?:;|$)`).exec(cookies ?? '')?.[1];
const setCookie = (c: Context, secret: string, ms: number): void => c.header('set-cookie', `${cookieName}=${secret}; Path=/; Max-Age=${ms / 1_000}; HttpOnly; Secure; SameSite=Strict`);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Families for an app where children play: an adult answers for each child, and two people play together only while one agreement holds between them. It runs
 * in the program of the app, on its base. No e-mail, no name, no birth date and no text that somebody wrote is ever kept.
 */
export function createAccounts(options: AccountsOptions): Accounts {
  const { base, path, words, signedIn, isInvited, onlyKnown = () => false, letIn = () => undefined, changed = () => undefined, log = () => undefined, now = Date.now } = options;
  const rules = createRules({ base, words, isInvited, onlyKnown, letIn, changed, log, now, noticeVersion: options.noticeVersion ?? (() => undefined) });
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
    if (secret) setCookie(c, secret, limits.adult);
    return reply(c, secret !== undefined);
  });
  /** Whatever the page sends, or whoever holds the device: the cookie goes. */
  router.post('/session/end', (c) => {
    setCookie(c, '', 0);
    return act(c, (_person, session) => rules.signOut(session));
  });
  /** Nobody is signed in on this device: it shows six digits, and becomes the device of a child when an adult types them. */
  router.post('/devices', async (c) => {
    const device = (await bodyOf(c)) && !rules.session(held(c)) ? rules.showDevice(held(c)) : undefined;
    if (!device) return reply(c, false);
    setCookie(c, device.secret, limits.child);
    return c.json({ digits: device.digits, until: device.until });
  });
  adult('/devices/attach', (own, { for: child, digits, code }) => rules.attach(own, code, digits, text(child)));
  adult('/devices/detach', (own, { for: id }) => rules.detach(own, text(id)));

  // The family.
  get('/family', (person) => person.kind === 'adult' && rules.family(person));
  adult('/people/me', (own, { nickname, code, declared }) => declared === true && rules.enter(own, nickname, code));
  adult('/people/child', (own, { nickname, code, declared }) => (declared === true ? rules.addChild(own, code, nickname) : undefined));
  adult('/people/erase', (own, { id, code }) => rules.erase(own, code, text(id)));
  adult('/people/forgot', rules.forget);

  // The two adults: six digits one way, two digits back.
  adult('/connections/digits', (own, { for: who }) => rules.giveDigits(own, text(who)));
  adult('/connections/accept', (own, { for: who, digits, code }) => rules.accept(own, code, digits, text(who)));
  adult('/connections/confirm', (own, { for: who, id, back, code }) => rules.confirm(own, code, text(who), text(id), back));
  adult('/connections/refuse', (own, { for: who, id }) => rules.refuse(own, text(who), text(id)));

  return {
    router,
    who(request) {
      const session = rules.session(secretIn(request.headers.cookie));
      return session && shown(session.person) && { person: session.person.id, session: session.id };
    },
    agreement: rules.agreement,
    isLive: rules.isLive,
    parental: rules.parental,
  };
}
