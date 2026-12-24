import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { createTables, type Base } from './tables.js';

const minute = 60_000;
const day = 1_440 * minute;
/** Milliseconds, then counts. */
export const limits = { digits: 10 * minute, locked: 60 * minute, adult: 30 * day, child: 90 * day, tries: 5, wishes: 5, waitingDevices: 100 } as const;

/** Two places in the closed lists of words of the app: never a text that somebody wrote. */
export type Nickname = readonly [number, number];
/** All that a family ever learns of somebody else. The id is opaque. */
export interface Person { readonly id: string; readonly nickname: Nickname; readonly kind: 'adult' | 'child' }

export interface Row { readonly id: string; readonly kind: 'adult' | 'child'; readonly nickname: string | null; readonly guardian: string | null; readonly wishes: string; readonly number: string | null; readonly code: string | null }
type Value = string | number | null;

export interface RulesOptions {
  readonly base: Base;
  readonly words: readonly [number, number];
  isInvited(number: string): boolean;
  changed(): void;
  now(): number;
}

const digest = (secret: string): string => createHash('sha256').update(secret).digest('base64url');
const token = (length: number): string => randomBytes(length).toString('base64url');
/** What a child tries first on a phone left open: four times the same digit, or four in a row. */
const isEasy = (code: string): boolean => /^(\d)\1+$/.test(code) || '0123456789'.includes(code) || '9876543210'.includes(code);
/** What the owner writes in the list: drawn, so it says nothing of anybody. */
const drawNumber = (): string => String(randomInt(100_000_000, 1_000_000_000));

export const shown = ({ id, nickname, kind }: Row): Person | undefined => (nickname === null ? undefined : { id, nickname: JSON.parse(nickname) as Nickname, kind });

/**
 * The rules of the families, each act in one turn. Who acts comes from a session, never from what a page says. Whatever opens something asks the parent's
 * code, for a phone left open is not a parent; stopping never does. A refusal never says why.
 */
export function createRules({ base, words, isInvited, changed, now }: RulesOptions) {
  createTables(base);
  const get = <T>(sql: string) => { const statement = base.prepare(sql); return (...values: Value[]): T | undefined => statement.get(...values) as T | undefined; };
  const run = (sql: string) => { const statement = base.prepare(sql); return (...values: Value[]): number => Number(statement.run(...values).changes); };

  const personOf = get<Row>('select * from person where id = ?');
  const adultOf = get<Row>('select * from person where sign_in = ?');
  const addPerson = run('insert into person (id, kind, nickname, guardian, declared_at, wishes, sign_in, number) values (?, ?, ?, ?, ?, ?, ?, ?)');
  const setAdult = run('update person set nickname = ?, code = ?, declared_at = ? where id = ?');
  const setNumber = run('update person set number = ?, code = null where id = ?');
  const dropPerson = run('delete from person where id = ?');
  const dropStrangers = run('delete from person where nickname is null and id not in (select person from session)');
  const sessionOf = get<{ id: string; person: string }>('select id, person from session where id = ? and until > ?');
  const addSession = run('insert into session (id, person, until) values (?, ?, ?)');
  const dropSession = run('delete from session where id = ?');
  const hideStranger = run('update session set id = ? where id = ? and person in (select id from person where nickname is null)');
  const dropSessions = run('delete from session where person = ?');
  const dropOldSessions = run('delete from session where until <= ?');

  /** All or nothing, then the app is told. If that fails, what an adult has just said still holds: the app also looks by itself. */
  const write = <T>(act: () => T): T => {
    base.exec('begin immediate');
    let done: T;
    try {
      done = act();
      base.exec('commit');
    } catch (error) {
      try { base.exec('rollback'); } catch { /* SQLite has done it already */ }
      throw error;
    }
    try { changed(); } catch { /* see above */ }
    return done;
  };

  /** Out. Somebody who is not known yet keeps their line, and so their number, until this session would have ended: nobody can draw numbers until one is in the list. */
  const endSession = (session: string): number => hideStranger(token(32), session) || dropSession(session);

  /** The adult who answers for this person: the guardian of a child, or the adult themselves. */
  const adultFor = (id: string): Row | undefined => { const person = personOf(id); return person?.guardian ? personOf(person.guardian) : person; };
  const answers = (adult: Row, id: string): boolean => adultFor(id)?.id === adult.id;
  const isOpen = (adult: Row | undefined): boolean => Boolean(adult?.code && adult.number && isInvited(adult.number));
  const isNickname = (value: unknown): value is Nickname =>
    Array.isArray(value) && value.length === 2 && value.every((place, at) => Number.isInteger(place) && place >= 0 && place < words[at]!);

  // Five wrong tries in an hour for one adult, whatever was typed: the parent's code, six digits, or the two digits read back.
  const tries = new Map<string, { wrong: number; until: number }>();
  const isLocked = ({ id }: Row): boolean => { const own = tries.get(id); return own !== undefined && own.until > now() && own.wrong >= limits.tries; };
  const wrong = ({ id }: Row): undefined => {
    const own = tries.get(id);
    if (own && own.until > now()) own.wrong += 1; else tries.set(id, { wrong: 1, until: now() + limits.locked });
    return undefined;
  };
  const isParent = (adult: Row, code: unknown): boolean => {
    if (!isOpen(adult) || isLocked(adult)) return false;
    const [salt, kept] = adult.code!.split('.') as [string, string];
    const right = typeof code === 'string' && timingSafeEqual(scryptSync(code, salt, 32), Buffer.from(kept, 'base64url'));
    if (!right) wrong(adult);
    return right;
  };


  return {
    session(secret: string | undefined): { id: string; person: Row } | undefined {
      const found = secret === undefined ? undefined : sessionOf(digest(secret), now());
      return found && { id: found.id, person: personOf(found.person)! };
    },
    isLive: (session: string): boolean => sessionOf(session, now()) !== undefined,

    /** An adult whom the sign-in knows. Somebody new gets a number, drawn: whoever starts again needs the yes of the owner again. */
    signIn(subject: string, before: string | undefined): string {
      const secret = token(32);
      write(() => {
        const known = adultOf(subject);
        const adult = known?.id ?? token(12);
        if (!known) addPerson(adult, 'adult', null, null, null, '[]', subject, drawNumber());
        if (!known?.nickname) dropSessions(adult); // a stranger fills no base by signing in again and again
        addSession(digest(secret), adult, now() + limits.adult);
        if (before) endSession(before);
        dropOldSessions(now());
        dropStrangers();
      });
      return secret;
    },
    signOut: (session: string): boolean => write(() => endSession(session)) === 1,

    /** The end of the first visit: a nickname, and the parent's code that only this adult knows. */
    enter(adult: Row, nickname: unknown, code: unknown): boolean {
      if (adult.code !== null || !isInvited(adult.number!) || !isNickname(nickname) || typeof code !== 'string' || !/^\d{4}$/.test(code) || isEasy(code)) return false;
      const salt = token(16);
      return write(() => setAdult(JSON.stringify(nickname), `${salt}.${scryptSync(code, salt, 32).toString('base64url')}`, now(), adult.id)) === 1;
    },
    /** A forgotten code: the family closes until the owner says yes to a new number. */
    forget: (adult: Row): boolean => adult.code !== null && write(() => setNumber(drawNumber(), adult.id)) === 1,
    addChild(adult: Row, code: unknown, nickname: unknown): { id: string } | undefined {
      if (!isNickname(nickname) || !isParent(adult, code)) return undefined;
      const id = token(12);
      write(() => {
        addPerson(id, 'child', JSON.stringify(nickname), adult.id, now(), '[]', null, null);
      });
      return { id };
    },
    /** A child, or the adult with their whole family: nothing of them stays in the base. */
    erase: (adult: Row, id: string): boolean => answers(adult, id) && write(() => dropPerson(id)) === 1,


  };
}
