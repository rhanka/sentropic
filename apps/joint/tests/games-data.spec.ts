import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takeJointConfig } from '../src/config.ts';
import { catalogSource, readGameIds } from '../src/games/catalog.ts';
import * as storage from '../src/games/data.ts';
import { createGamesData, type GamesDatabase, type GamesQuery } from '../src/games/data.ts';
import type { Marks } from '../src/games/marks.ts';
import { GamesUnavailable } from '../src/games/ports.ts';

const target = { app: 'games', kind: 'game', id: 'example' };
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const reference = '22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const person = `adults/person/${id}`;
const opinion = `adults/opinion/${reference}`;
const text = `adults/text/${reference}.3`;

function fixture() {
  const events: string[] = [];
  const keys = new Set<string>();
  const cursors: (string | undefined)[] = [];
  const logs: string[] = [];
  const state = {
    epoch: 'initial', replayEpoch: null as string | null, replayAfter: null as string | null,
    hook: undefined as GamesQuery | undefined,
    catalog: ['example'] as string[] | null,
  };
  const bucket: Marks = {
    check: async () => {},
    has: async (key) => keys.has(key),
    async *list(after) {
      cursors.push(after);
      yield* [...keys].sort().filter((key) => !after || key > after);
    },
    async put(key) { events.push(key); keys.add(key); },
  };
  const statements: Parameters<GamesQuery>[] = [];
  const query: GamesQuery = async (sql, values) => {
    events.push(sql);
    statements.push([sql, values]);
    if (sql.startsWith('SELECT json_build_array')) {
      return { rows: [{ epoch: state.epoch, replay_epoch: state.replayEpoch, replay_after: state.replayAfter }] };
    }
    if (sql.startsWith('UPDATE games.restore_epoch SET replay_epoch =')) {
      state.replayEpoch = typeof values?.[1] === 'string' ? String(values[0]) : null;
      state.replayAfter = typeof values?.[1] === 'string' ? values[1] : null;
    }
    if (sql.startsWith('SELECT ids')) return { rows: state.catalog ? [{ ids: state.catalog }] : [] };
    if (sql.startsWith('INSERT INTO games.catalog')) {
      state.catalog = JSON.parse(String(values?.[0])) as string[];
    }
    if (sql === 'SELECT id FROM games.adults WHERE id = $1') return { rows: [{ id }] };
    return state.hook?.(sql, values) ?? { rows: [] };
  };
  const database: GamesDatabase = { query, transaction: (work) => work(query) };
  const data = createGamesData(database, bucket, async () => null, (line) => logs.push(line));
  return { events, bucket, keys, statements, database, data, state, logs, cursors };
}

it('logs replay start and completion and preserves newer text revisions during replay', async () => {
  const { data, keys, logs, statements } = fixture();
  keys.add(person).add(opinion).add(text);
  equal(data.hasGame('example'), false);
  await data.ready();
  ok(statements.some(([sql, values]) => sql.includes('feedbacks_erase_account') && values?.[0] === id));
  ok(statements.some(([sql, values]) => sql === 'DELETE FROM games.adults WHERE id = $1' && values?.[0] === id));
  ok(statements.some(([sql, values]) => sql.includes('DELETE FROM games.feedbacks_ratings') && values?.[1] === reference));
  ok(statements.some(([sql, values]) => sql.includes('text_revision <= $3') && values?.[2] === 3));
  equal(data.hasGame('example'), true);
  deepEqual(logs, ['Games erasure replay started', 'Games erasure replay completed']);
});

it('refuses reads on a live database epoch change until erasure replay completes', async () => {
  const { data, keys, state, events, cursors } = fixture();
  await data.ready();
  keys.add(person);
  state.epoch = 'restored';
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  state.hook = async (sql) => {
    if (sql.includes('feedbacks_erase_account')) {
      entered.resolve();
      await finish.promise;
    }
    return { rows: [] };
  };
  try {
    await rejects(data.ready(false));
    await entered.promise;
    await rejects(data.ready(false));
  } finally {
    finish.resolve();
  }
  await data.ready();
  await data.ready(false);
  deepEqual(cursors, [undefined, undefined]);
  ok(events.some((sql) => sql.startsWith('UPDATE games.feedbacks_apps SET last_erasure')));
  ok(events.includes('DELETE FROM games.adults WHERE id = $1'));
});

it('ignores stray keys and resumes replay from the last committed mark', async () => {
  const { data, keys, state, logs, cursors, events } = fixture();
  keys.add('adults/').add(opinion).add(person).add(text);
  state.hook = async (sql) => {
    if (sql.includes('feedbacks_erase_account')) {
      throw Object.assign(new Error('transient database error'), { code: '42501' });
    }
    return { rows: [] };
  };
  await rejects(data.ready(), /transient database error/u);
  ok(logs.includes('Games erasure recovery failed (Error 42501)'));
  ok(logs.every((line) => !line.includes('transient database error')));
  state.hook = undefined;
  await data.ready();
  deepEqual(cursors, [undefined, opinion]);
  equal(events.filter((sql) => sql.startsWith('DELETE FROM games.feedbacks_ratings')).length, 1);
  equal(logs.filter((line) => line === 'Games ignored an unrecognized erasure key').length, 1);
  deepEqual([...keys], ['adults/', opinion, person, text]);
});

it('resumes partial replay from the database checkpoint after a worker restart', async () => {
  const { data, database, bucket, keys, state, cursors, events } = fixture();
  keys.add(opinion).add(person);
  state.hook = async (sql) => {
    if (sql.includes('feedbacks_erase_account')) throw new Error('transient database error');
    return { rows: [] };
  };
  await rejects(data.ready(), /transient database error/u);
  state.hook = undefined;
  const restarted = createGamesData(database, bucket, async () => null, () => {});
  await restarted.ready();
  deepEqual(cursors, [undefined, opinion]);
  equal(events.filter((sql) => sql.startsWith('DELETE FROM games.feedbacks_ratings')).length, 1);
  equal(state.replayAfter, null);
});
it('writes a person mark before SQL and retries only that key after SQL failure', async () => {
  const { data, bucket, events, state, cursors } = fixture();
  await data.ready();
  bucket.list = async function* () { throw new Error('list unavailable'); };
  state.hook = async (sql) => {
    if (sql.startsWith('SELECT id, age')) return { rows: [{ id, age: 'declared' }] };
    if (sql.includes('feedbacks_erase_account')) throw new Error('db failed after mark');
    return { rows: [] };
  };
  await rejects(data.erase('alice'), /db failed after mark/u);
  const markAt = events.indexOf(person);
  ok(markAt >= 0 && events[markAt + 1]?.includes('feedbacks_erase_account'));
  state.hook = undefined;
  await data.ready();
  deepEqual(cursors, [undefined]);
  ok(events.includes('DELETE FROM games.adults WHERE id = $1'));
});

it('refuses opinion writes for an account erased while a request was in flight', async () => {
  const { data, database } = fixture();
  await data.ready();
  const query = database.query;
  database.query = (sql, values) => sql === 'SELECT id FROM games.adults WHERE id = $1'
    ? Promise.resolve({ rows: [] })
    : query(sql, values);
  await rejects(data.opinions.put({ target, accountId: id, stars: 4 }, new Date().toISOString()), /adult_required/u);
});

it('uses a finite client-side query timeout as well as a server-side statement timeout', () => {
  const { gamesDatabaseTimeouts } = storage;
  ok(gamesDatabaseTimeouts, 'Games pool has no client timeout configuration');
  ok(gamesDatabaseTimeouts.statement_timeout > 0);
  ok(gamesDatabaseTimeouts.query_timeout > gamesDatabaseTimeouts.statement_timeout);
  ok(gamesDatabaseTimeouts.query_timeout <= 5_000);
});

it('rejects a catalog that removes games and accepts a valid additive retry', async (t) => {
  const { database, bucket, statements } = fixture();
  const logs: string[] = [];
  t.mock.method(Date, 'now', () => 0);
  let accepted = 0;
  const update = { ids: ['another'], accept: () => { accepted++; } };
  const data = createGamesData(database, bucket, async () => update, (line) => logs.push(line));
  await data.ready();
  equal(data.hasGame('example'), true);
  equal(data.hasGame('another'), false);
  equal(logs.at(-1), 'Games catalog update rejected (Error)');
  equal(accepted, 0);
  update.ids.push('example');
  t.mock.method(Date, 'now', () => 2_001);
  await data.ready();
  equal(accepted, 1);
  equal(data.hasGame('another'), true);
  ok(statements.some(([sql, values]) => sql.startsWith('INSERT INTO games.catalog') && values?.[0] === '["another","example"]'));
});

it('reapplies an unchanged catalog file when a live restore has older or missing catalog rows', async (t) => {
  const { database, bucket, state } = fixture();
  const directory = await mkdtemp(join(tmpdir(), 'games-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'catalog.json');
  const shipped = ['example', 'another'];
  await writeFile(path, JSON.stringify({ schemaVersion: 1, version: 'test', games: shipped }));
  const data = createGamesData(database, bucket, catalogSource(path), () => {});
  await data.ready();
  for (const [epoch, restored] of [['old', ['example']], ['empty', null]] as const) {
    state.epoch = epoch;
    state.catalog = restored ? [...restored] : null;
    await data.ready();
    equal(data.hasGame('another'), true);
    deepEqual(state.catalog, shipped);
  }
});

it('loads the catalog before returning ready to a caller that joins replay', async () => {
  const { bucket, data } = fixture();
  const release = Promise.withResolvers<void>();
  bucket.list = async function* () { await release.promise; };
  await rejects(data.ready(false), GamesUnavailable);
  const ready = data.ready();
  release.resolve();
  await ready;
  equal(data.hasGame('example'), true);
});

it('erases a declaration already queued and reserves admission when ordinary writes fill the queue', async () => {
  const { data, state, keys } = fixture();
  await data.ready();
  const release = Promise.withResolvers<void>();
  let declared = false;
  state.hook = async (sql) => {
    if (sql.startsWith('INSERT INTO games.adults')) {
      await release.promise;
      declared = true;
      return { rows: [{ id, age: 'declared' }] };
    }
    if (sql.startsWith('SELECT id, age') && declared) return { rows: [{ id, age: 'declared' }] };
    if (sql.startsWith('DELETE FROM games.adults')) declared = false;
    return { rows: [] };
  };
  const writes = Array.from({ length: 32 }, () => data.declare('alice'));
  const erasure = data.erase('alice');
  const completed = Promise.all([...writes, erasure]);
  try {
    await rejects(data.declare('alice'), GamesUnavailable);
  } finally {
    release.resolve();
    await completed;
  }
  equal(declared, false);
  ok(keys.has(person));
});

it('does not withdraw or replace an opinion when its marker cannot be written', async () => {
  const { data, bucket, state, events, cursors } = fixture();
  await data.ready();
  const date = new Date('2026-12-31T18:05:00Z');
  const prior = { app: 'games', target_kind: 'game', target_id: 'example', account_id: id, rating_id: reference,
    stars: 4, text: 'old', text_state: 'received', text_revision: 1, text_changed_at: date,
    created_at: date, updated_at: date };
  bucket.put = async (key) => { events.push(key); throw new Error('no write permission'); };
  state.hook = async () => ({ rows: [prior] });
  await rejects(data.opinions.put({ target, accountId: id, stars: 4, text: 'new' }, date.toISOString()), /no write permission/u);
  ok(events.includes(`adults/text/${reference}.1`));
  await data.ready();
  await rejects(data.opinions.withdraw(target, id), /no write permission/u);
  ok(events.includes(opinion));
  deepEqual(cursors, [undefined]);
  ok(!events.some((sql) => /INSERT INTO games.feedbacks_ratings|feedbacks_withdraw/u.test(sql)));
});

it('validates the shipped catalog without normalizing game identifiers', () => {
  const list = { schemaVersion: 1, version: '0.2.160', games: ['aligne-4'] };
  deepEqual(readGameIds(JSON.stringify(list)), ['aligne-4']);
  for (const games of [['ALIGNE'], ['aligne-4', 'aligne-4'], ['a_b']]) {
    throws(() => readGameIds(JSON.stringify({ ...list, games })), /Invalid Games catalog/u);
  }
});

it('passes Games settings only to Games and clears them from the supervisor environment', () => {
  const env = {
    JOINT_FUNCTIONS: 'pages,games,remote', GAMES_DATABASE_URL: 'games-placeholder-dsn',
    GAMES_UNKNOWN: 'ignored', REMOTE_DB_URL: 'remote-placeholder-dsn',
  };
  const { functions: [pages, games, remote] } = takeJointConfig(env);
  deepEqual(games?.env, { GAMES_PORT: '8082', GAMES_DATABASE_URL: 'games-placeholder-dsn' });
  equal(pages?.env.GAMES_DATABASE_URL, undefined);
  equal(remote?.env.GAMES_DATABASE_URL, undefined);
  equal('GAMES_DATABASE_URL' in env, false);
  equal('GAMES_UNKNOWN' in env, false);
});
