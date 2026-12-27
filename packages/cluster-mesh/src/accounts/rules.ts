// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { childRights, type ChildRight, type ChildState } from './child-rights.js';
import { createParentalTransactions } from './parental-transactions.js';
import { createTables, erasureIds, inOneGo, type Base } from './tables.js';

const minute = 60_000;
const day = 1_440 * minute;
/** Milliseconds, then counts. */
export const limits = { digits: 10 * minute, locked: 60 * minute, adult: 30 * day, child: 90 * day, tries: 5, wishes: 5, waitingDevices: 100 } as const;

/** Two places in the closed lists of words of the app: never a text that somebody wrote. */
export type Nickname = readonly [number, number];
/** All that a family ever learns of somebody else. The id is opaque. */
export interface Person { readonly id: string; readonly nickname: Nickname; readonly kind: 'adult' | 'child' }
/** `yes`: they may play together now. `waiting`: asked for by this player; nobody says whether somebody has this nickname, so its `kind` means nothing. It is there because the pages leave out whoever has none. */
export interface Contact extends Person { readonly state: 'yes' | 'waiting' }
/** For the adult who answers. `confirm`: the other adult has said yes, and reads two digits to type here. `read`: these two digits are to read to the other adult. */
export interface Friend extends Person { readonly state: 'yes' | 'confirm' | 'read'; readonly back?: number }
/** `withdrawn`: the people whose agreement with this one was ended by `withdrawAll`, until a new one or a no. */
export interface Member extends Person { readonly state?: ChildState; readonly devices: number; readonly wishes: readonly Nickname[]; readonly friends: readonly Friend[]; readonly withdrawn: readonly Person[] }
/** `ready`: the first visit is over. `locked`: too many wrong tries, for an hour. `again`: somebody of this family still has an agreement to give again, or to refuse. */
export interface Family { readonly number: string; readonly invited: boolean; readonly ready: boolean; readonly locked: boolean; readonly again: boolean; readonly people: readonly Member[] }

export interface Row { readonly id: string; readonly kind: 'adult' | 'child'; readonly nickname: string | null; readonly guardian: string | null; readonly wishes: string; readonly number: string | null; readonly code: string | null; readonly sign_in: string | null }
interface Line { readonly id: string; readonly a: string; readonly b: string; readonly yes_a: number | null; readonly yes_b: number | null; readonly back: number | null; readonly until: number | null }
type Value = string | number | null;
/** What six digits stand for: a device that shows them, by the digest of its cookie, or the person for whom an adult has asked for them. */
interface Waiting { readonly use: 'device' | 'friend'; readonly of: string; readonly until: number; readonly revision?: number; readonly number?: string | null }

export interface RulesOptions {
  readonly base: Base;
  readonly words: readonly [number, number];
  isInvited(number: string): boolean;
  /** Asked before whatever makes a person or opens the device of a child: a route that comes later asks it too. */
  onlyKnown(): boolean;
  letIn(person: string): void;
  changed(): void;
  onErase(ids: readonly string[]): void;
  onRecovery(ids: readonly string[]): void;
  log(message: string): void;
  now(): number;
  noticeVersion(): string | undefined;
  readonly configuredRights: readonly ChildRight[];
}

export const digest = (secret: string): string => createHash('sha256').update(secret).digest('base64url');
const token = (length: number): string => randomBytes(length).toString('base64url');
/** What a child tries first on a phone left open: four times the same digit, or four in a row. */
const isEasy = (code: string): boolean => /^(\d)\1+$/.test(code) || '0123456789'.includes(code) || '9876543210'.includes(code);
const wishId = (nickname: Nickname): string => `wish-${nickname.join('-')}`;
const sorted = (one: string, two: string): [string, string] => (one < two ? [one, two] : [two, one]);

export const shown = ({ id, nickname, kind }: Row): Person | undefined => (nickname === null ? undefined : { id, nickname: JSON.parse(nickname) as Nickname, kind });

/**
 * The rules of the families, each act in one turn. Who acts comes from a session, never from what a page says. Whatever opens something asks the parent's
 * code, for a phone left open is not a parent, and so does erasing, which no new yes undoes. Stopping never does. A refusal never says why.
 */
export function createRules({ base, words, isInvited, onlyKnown, letIn, changed, onErase, onRecovery, log, now, noticeVersion, configuredRights }: RulesOptions) {
  createTables(base);
  const rights = childRights(base, configuredRights);
  const get = <T>(sql: string) => { const statement = base.prepare(sql); return (...values: Value[]): T | undefined => statement.get(...values) as T | undefined; };
  const all = <T>(sql: string) => { const statement = base.prepare(sql); return (...values: Value[]): T[] => statement.all(...values) as T[]; };
  const run = (sql: string) => { const statement = base.prepare(sql); return (...values: Value[]): number => Number(statement.run(...values).changes); };
  /** One id for two columns. Written `? in (a, b)`, SQLite would use no index and read the whole table. */
  const twice = <T>(ask: (...values: Value[]) => T) => (id: string): T => ask(id, id);

  const personOf = get<Row>('select * from person where id = ?');
  const adultOf = get<Row>('select * from person where sign_in = ?');
  const isTaken = get('select id from person where number = ?');
  const familyOf = twice(all<Row>('select * from person where id = ? or guardian = ? order by kind, declared_at, id'));
  const addPerson = run('insert into person (id, kind, nickname, guardian, declared_at, wishes, sign_in, number) values (?, ?, ?, ?, ?, ?, ?, ?)');
  const setAdult = run('update person set nickname = ?, code = ?, declared_at = ? where id = ?');
  const setNumber = run('update person set number = ?, code = null where id = ?');
  const setWishes = run('update person set wishes = ? where id = ?');
  const dropPerson = run('delete from person where id = ?');
  const noteErased = run('insert or ignore into erased (id) values (?)');
  const sessionOf = get<{ id: string; person: string }>('select id, person from session where id = ? and until > ?');
  const devicesOf = all('select id from session where person = ? and until > ?');
  const addSession = run('insert into session (id, person, until) values (?, ?, ?)');
  const dropSession = run('delete from session where id = ?');
  const dropSessions = run('delete from session where person = ?');
  const dropFamilySessions = twice(run('delete from session where person in (select id from person where id = ? or guardian = ?)'));
  const dropLines = twice(run('delete from may_play_with where a = ? or b = ?'));
  const dropWithdrawnLines = twice(run('delete from withdrawn where a = ? or b = ?'));
  const lineOf = get<Line>('select * from may_play_with where a = ? and b = ?');
  const linesOf = twice(all<Line>('select * from may_play_with where a = ? or b = ? order by max(yes_a, yes_b), id'));
  const addLine = run('insert into may_play_with (id, a, b, yes_a, yes_b, back, until) values (?, ?, ?, ?, ?, ?, ?)');
  const sayYes = run('update may_play_with set yes_a = coalesce(yes_a, ?), yes_b = coalesce(yes_b, ?), back = null, until = null where id = ?');
  const dropLine = run('delete from may_play_with where a = ? and b = ?');
  const withdrawnOf = twice(all<Pick<Line, 'a' | 'b'>>('select a, b from withdrawn where a = ? or b = ?'));
  const dropWithdrawn = run('delete from withdrawn where a = ? and b = ?');
  // What is over: a session that is too old, an exchange that nobody has finished, and an adult who has left before the end of the first visit.
  const dropOldSessions = run('delete from session where until <= ?');
  const dropOldLines = run('delete from may_play_with where until <= ?');
  const dropStrangers = run('delete from person where nickname is null and id not in (select person from session)');
  const totalChanges = get<{ count: number }>('select total_changes() as count');
  const notify = () => { try { changed(); } catch { log('changed failed'); } };

  /** What is over leaves the base with each write. Then the app is told: if that fails, what an adult has just said still holds, for the app also looks by itself. After `false` nothing was written, and nothing follows. */
  const write = <T>(act: () => T): T => {
    const done = inOneGo(base, () => {
      const said = act();
      if (said !== false) { dropOldSessions(now()); dropOldLines(now()); dropStrangers(); }
      return said;
    });
    if (done !== false) notify();
    return done;
  };

  const use = <T>(act: () => T): T => {
    const { done, dirty } = inOneGo(base, () => {
      const before = totalChanges()!.count;
      const done = act();
      return { done, dirty: totalChanges()!.count !== before };
    });
    if (dirty) notify();
    return done;
  };

  /** What the owner writes in the list: drawn, so it says nothing of anybody. Never one that is in the list already: nobody gets a yes by drawing again and again. */
  const newNumber = (): string => {
    let number: string;
    let left = 9; // a list that says yes to everything has no other number
    do number = String(randomInt(100_000_000, 1_000_000_000)); while (isTaken(number) || (isInvited(number) && (left -= 1) > 0));
    return number;
  };

  /** The adult who answers for this person: the guardian of a child, or the adult themselves. */
  const adultFor = (id: string): Row | undefined => { const person = personOf(id); return person?.guardian ? personOf(person.guardian) : person; };
  const answers = (adult: Row, id: string): boolean => adultFor(id)?.id === adult.id;
  const isOpen = (adult: Row | undefined): boolean => Boolean(adult?.code && adult.number && isInvited(adult.number));
  const active = (id: string): boolean => rights.state(id, false)?.state !== 'suspended';
  const areOpen = (one: string, two: string): boolean => active(one) && active(two) && isOpen(adultFor(one)) && isOpen(adultFor(two));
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
  const knowsCode = (adult: Row, code: unknown): boolean => {
    if (adult.code === null || isLocked(adult)) return false;
    const [salt = '', hash = ''] = adult.code.split('.');
    const kept = Buffer.from(hash, 'base64url');
    const right = typeof code === 'string' && kept.length === 32 && timingSafeEqual(scryptSync(code, salt, 32), kept);
    if (!right) wrong(adult);
    return right;
  };
  const isParent = (adult: Row, code: unknown): boolean => isOpen(adult) && knowsCode(adult, code);

  // Six digits: in memory only, ten minutes, one use. Alone they open nothing.
  const waiting = new Map<string, Waiting>();
  /** New digits take the place of those of `before`. */
  const give = (use: Waiting['use'], of: string, before = of): { digits: string; until: number } | undefined => {
    for (const [digits, other] of waiting) if (other.until <= now() || other.of === before) waiting.delete(digits);
    if (use === 'device' && [...waiting.values()].filter((other) => other.use === use).length >= limits.waitingDevices) return undefined;
    let digits: string;
    do digits = String(randomInt(1_000_000)).padStart(6, '0'); while (waiting.has(digits));
    const until = now() + limits.digits;
    waiting.set(digits, use === 'friend'
      ? { use, of, until, revision: rights.state(of, false)?.revision, number: adultFor(of)?.number }
      : { use, of, until });
    return { digits, until };
  };
  /** The right digits, but too late or for somebody who does not fit, are not a wrong try and are not used up. */
  const take = (adult: Row, digits: unknown, use: Waiting['use'], fits?: (of: string) => boolean): Waiting | undefined => {
    const found = typeof digits === 'string' ? waiting.get(digits) : undefined;
    if (found?.use !== use) return wrong(adult);
    if (found.until <= now() || fits?.(found.of) === false) return undefined;
    if (use === 'friend' && (found.number !== adultFor(found.of)?.number || found.revision !== rights.state(found.of, false)?.revision)) return undefined;
    waiting.delete(digits as string);
    return found;
  };

  /** One line for two people: the one before goes, with its two yes. The second yes comes before the end of the six digits; without `exchange`, one adult answers for both. */
  const join = (one: string, two: string, adult: Row, exchange?: { readonly back: number; readonly until: number }): void => {
    const [a, b] = sorted(one, two);
    dropLine(a, b);
    if (!exchange) dropWithdrawn(a, b);
    addLine(token(12), a, b, answers(adult, a) ? now() : null, answers(adult, b) ? now() : null, exchange?.back ?? null, exchange?.until ?? null);
  };
  const dropWish = (id: string, nickname: string | null | undefined): void => {
    const wishes = JSON.parse(personOf(id)!.wishes) as Nickname[];
    setWishes(JSON.stringify(wishes.filter((wish) => JSON.stringify(wish) !== nickname)), id);
  };
  const isFresh = (line: Line): boolean => line.until !== null && line.until > now();
  const agreement = (one: string, two: string): string | undefined => {
    const line = lineOf(...sorted(one, two));
    return line && line.yes_a !== null && line.yes_b !== null && areOpen(one, two) ? line.id : undefined;
  };
  const newChild = (adult: Row, nickname: Nickname, time: number) => {
    const childId = token(12);
    addPerson(childId, 'child', JSON.stringify(nickname), adult.id, time, '[]', null, null);
    return { childId, revision: 1 };
  };
  const stopChild = (id: string): void => {
    dropSessions(id);
    dropLines(id);
    dropWithdrawnLines(id);
  };
  const children = (id: string): Row[] => familyOf(id).filter((member) => member.kind === 'child');
  const detachDevices = (id: string): boolean => {
    const dropped = dropSessions(id);
    rights.bump(id);
    return dropped > 0 || personOf(id)?.kind === 'child';
  };
  const parental = createParentalTransactions({
    rights, write, use, now, noticeVersion, onlyKnown, knowsCode, isNickname, isOpen, children, newChild, stopChild, detachDevices,
    person: personOf,
    session: (id) => {
      const found = sessionOf(id, now());
      return found && personOf(found.person);
    },
    devices: (id) => devicesOf(id, now()).length,
    openDevice: (id, time) => {
      const secret = token(32);
      addSession(digest(secret), id, time + limits.child);
      return secret;
    },
  });

  return {
    agreement, parental,
    session(secret: string | undefined): { id: string; person: Row } | undefined {
      const found = secret === undefined ? undefined : sessionOf(digest(secret), now());
      return found && { id: found.id, person: personOf(found.person)! };
    },
    isLive: (session: string): boolean => sessionOf(session, now()) !== undefined,

    /** An adult whom the sign-in knows. Somebody new gets a number, drawn: whoever starts again needs the yes of the owner again. `undefined`: `onlyKnown`, and this adult has no parent's code here, for one reason or another. */
    signIn(subject: string, before: string | undefined): string | undefined {
      const secret = token(32);
      const own = digest(subject);
      const isIn = write(() => {
        const known = adultOf(own);
        const isClosed = onlyKnown();
        if (isClosed && !known?.code) return false;
        const adult = known?.id ?? token(12);
        if (!known) addPerson(adult, 'adult', null, null, null, '[]', own, newNumber());
        if (!known?.nickname) dropSessions(adult); // a stranger fills no base by signing in again and again
        if (before) dropSession(before);
        addSession(digest(secret), adult, now() + limits.adult);
        if (isClosed) letIn(adult);
        return true;
      });
      return isIn ? secret : undefined;
    },
    signOut: (session: string): boolean => write(() => dropSession(session)) === 1,

    /** The end of the first visit: a nickname, and the parent's code that only this adult knows. */
    enter(adult: Row, nickname: unknown, code: unknown): boolean {
      if (onlyKnown() || adult.code !== null || !isInvited(adult.number!) || !isNickname(nickname) || typeof code !== 'string' || !/^\d{4}$/.test(code) || isEasy(code)) return false;
      const salt = token(16);
      return write(() => setAdult(JSON.stringify(nickname), `${salt}.${scryptSync(code, salt, 32).toString('base64url')}`, now(), adult.id)) === 1;
    },
    /** A forgotten code: every device is out, and the family closes until the owner says yes to a new number. */
    forget(adult: Row, subject: string | undefined): boolean {
      if (!subject || adult.sign_in !== digest(subject) || adult.code === null) return false;
      const reset = write(() => {
        const family = familyOf(adult.id);
        onRecovery(family.map(({ id }) => id));
        for (const { id, kind } of family) {
          if (kind === 'child') rights.revoke(id);
          dropLines(id);
          dropWithdrawnLines(id);
        }
        dropFamilySessions(adult.id);
        return setNumber(newNumber(), adult.id) === 1;
      });
      if (reset) tries.delete(adult.id);
      return reset;
    },
    /** Membership creates a profile with every right off. */
    addChild(adult: Row, code: unknown, nickname: unknown): { id: string } | undefined {
      if (onlyKnown() || !isNickname(nickname) || !isParent(adult, code)) return undefined;
      return { id: write(() => newChild(adult, nickname, now())).childId };
    },
    /** A child, or the adult with their whole family: nothing of them stays in the base but this id, until the app has marked it outside. Also for a family that the owner has closed. */
    erase: (adult: Row, code: unknown, id: string): boolean => answers(adult, id) && knowsCode(adult, code) && write(() => {
      const ids = erasureIds(base, [id]);
      onErase(ids);
      for (const erased of ids) noteErased(erased);
      return dropPerson(id) === 1;
    }),

    /** On the device of a child: a secret for its cookie, and six digits to show. */
    showDevice(before: string | undefined): { secret: string; digits: string; until: number } | undefined {
      if (onlyKnown()) return undefined;
      const secret = token(32);
      const given = give('device', digest(secret), before && digest(before));
      return given && { secret, ...given };
    },
    attach(adult: Row, code: unknown, digits: unknown, child: string): boolean {
      if (onlyKnown() || child === adult.id || !active(child) || !answers(adult, child) || !isParent(adult, code)) return false;
      const found = take(adult, digits, 'device');
      return found !== undefined && write(() => addSession(found.of, child, now() + limits.child)) === 1;
    },
    /** All the devices of this child, or all those of the adult. */
    detach: (adult: Row, id: string): boolean => answers(adult, id) && write(() => detachDevices(id)),

    /** Six digits that this adult reads to the other one, for themselves or for one child. Without the code: they open nothing, and the yes of this adult asks for it at the end. */
    giveDigits: (adult: Row, who: string) => (isOpen(adult) && active(who) && answers(adult, who) ? give('friend', who) : undefined),
    /** The other adult types them for their own side: that is their yes. Two digits come back, to read to the first adult. */
    accept(adult: Row, code: unknown, digits: unknown, who: string): { id: string; back: number | undefined } | undefined {
      if (!active(who) || !answers(adult, who) || !isParent(adult, code)) return undefined;
      const found = take(adult, digits, 'friend', (other) => other !== who && active(other) && personOf(other) !== undefined);
      if (!found) return undefined;
      const { of: other, until } = found;
      const back = answers(adult, other) ? undefined : randomInt(10, 100); // one adult for both: there is nobody to read them to
      write(() => join(who, other, adult, back === undefined ? undefined : { back, until }));
      return { id: other, back };
    },
    /** The first adult types the two digits: that is their yes, to that very person. */
    confirm(adult: Row, code: unknown, who: string, other: string, back: unknown): boolean {
      const line = lineOf(...sorted(who, other));
      if (!line || !active(who) || !active(other) || !answers(adult, who) || (line.a === who ? line.yes_a : line.yes_b) !== null || !isFresh(line) || !isParent(adult, code)) return false;
      if (line.back !== back) { wrong(adult); return false; }
      write(() => {
        sayYes(line.a === who ? now() : null, line.b === who ? now() : null, line.id);
        dropWithdrawn(line.a, line.b);
        dropWish(who, personOf(other)!.nickname);
        dropWish(other, personOf(who)!.nickname);
      });
      return true;
    },
    /** A no, without any code, by the player or by the adult who answers for them: the whole line goes, both yes with it, and nobody is asked again. */
    refuse: (by: Row, who: string, other: string): boolean => (by.id === who || answers(by, who)) && write(() => dropLine(...sorted(who, other)) + dropWithdrawn(...sorted(who, other))) > 0,

    wish(person: Row, nickname: unknown): void {
      const wishes = JSON.parse(person.wishes) as Nickname[];
      if (!isNickname(nickname) || wishes.length >= limits.wishes || wishes.some((wish) => wishId(wish) === wishId(nickname))) return;
      write(() => setWishes(JSON.stringify([...wishes, [nickname[0], nickname[1]]]), person.id));
    },
    unwish(person: Row, id: string): boolean {
      const wishes = JSON.parse(person.wishes) as Nickname[];
      const left = wishes.filter((wish) => wishId(wish) !== id);
      return left.length < wishes.length && write(() => setWishes(JSON.stringify(left), person.id)) === 1;
    },

    friends(person: Row): Contact[] {
      const together = linesOf(person.id).filter(({ a, b }) => agreement(a, b)).map(({ a, b }) => ({ ...shown(personOf(a === person.id ? b : a)!)!, state: 'yes' as const }));
      const wishes = (JSON.parse(person.wishes) as Nickname[]).map((nickname) => ({ id: wishId(nickname), nickname, kind: 'child' as const, state: 'waiting' as const }));
      return [...together, ...wishes];
    },
    /** All the lines in force are here, also those of a family that the owner has closed: an adult can always say no. */
    family(adult: Row): Family {
      const friend = (line: Line, own: string): Friend[] => {
        const person = shown(personOf(line.a === own ? line.b : line.a)!)!;
        if (line.yes_a !== null && line.yes_b !== null) return [{ ...person, state: 'yes' }];
        if (!isFresh(line)) return [];
        return [(line.a === own ? line.yes_a : line.yes_b) === null ? { ...person, state: 'confirm' } : { ...person, state: 'read', back: line.back! }];
      };
      const members = familyOf(adult.id).flatMap((row): Member[] => {
        const person = shown(row);
        const withdrawn = withdrawnOf(row.id).filter(({ a, b }) => areOpen(a, b)).flatMap(({ a, b }) => shown(personOf(a === row.id ? b : a)!) ?? []);
        const state = rights.state(row.id, false)?.state;
        return person ? [{ ...person, ...(state && { state }), devices: devicesOf(row.id, now()).length, wishes: JSON.parse(row.wishes) as Nickname[], friends: linesOf(row.id).flatMap((line) => friend(line, row.id)), withdrawn }] : [];
      });
      return { number: adult.number!, invited: isInvited(adult.number!), ready: adult.code !== null, locked: isLocked(adult), again: members.some((member) => member.withdrawn.length > 0), people: members };
    },
  };
}
