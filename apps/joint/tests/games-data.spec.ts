import { expect, it, vi } from 'vitest';
import { takeJointConfig } from '../src/config.ts';
import { readGameIds } from '../src/games/catalog.ts';
import { createGamesData, type GamesDatabase, type GamesQuery } from '../src/games/data.ts';
import type { Marks } from '../src/games/marks.ts';

const target = { app: 'games', kind: 'game', id: 'example' };
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const reference = '22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function fixture() {
  const events: string[] = [];
  const keys = new Set<string>();
  const bucket: Marks = {
    check: async () => {},
    async *list() { yield* keys; },
    async put(key) { events.push(key); keys.add(key); },
  };
  const query = vi.fn<GamesQuery>(async (sql) => {
    events.push(sql);
    if (sql.startsWith('SELECT ids')) return { rows: [{ ids: ['example'] }] };
    return { rows: [] };
  });
  const database: GamesDatabase = { query, transaction: (work) => work(query) };
  return { events, bucket, keys, query, database };
}

it('replays person, opinion and text marks before opening and preserves newer text revisions', async () => {
  const { database, bucket, keys, query } = fixture();
  keys.add(`adults/person/${id}`).add(`adults/opinion/${reference}`).add(`adults/text/${reference}.3`);
  const data = createGamesData(database, bucket, async () => null, () => {});
  expect(data.hasGame('example')).toBe(false);
  await data.ready();
  expect(query).toHaveBeenCalledWith(expect.stringContaining('feedbacks_erase_account'), [id, 'games', expect.any(String)]);
  expect(query).toHaveBeenCalledWith('DELETE FROM games.adults WHERE id = $1', [id]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM games.feedbacks_ratings'), ['games', reference]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('text_revision <= $3'), ['games', reference, 3]);
  expect(data.hasGame('example')).toBe(true);
});

it('writes the person mark before SQL and blocks recovery on bucket failure', async () => {
  const { database, bucket, events, query } = fixture();
  const data = createGamesData(database, bucket, async () => null, () => {});
  await data.ready();
  query.mockRejectedValueOnce(new Error('db failed after mark'));
  await expect(data.erase({ id, age: 'declared' })).rejects.toThrow('db failed after mark');
  expect(events.at(-1)).toBe(`adults/person/${id}`);
  const list = bucket.list;
  bucket.list = async function* () { throw new Error('bucket unavailable'); };
  await expect(data.ready()).rejects.toThrow('bucket unavailable');
  bucket.list = list;
  await data.ready();
  expect(events.at(-1)).toBe('DELETE FROM games.adults WHERE id = $1');
});

it('rejects a catalog that removes games and accepts a valid additive retry', async () => {
  const { database, bucket, query } = fixture();
  const log = vi.fn();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    const accept = vi.fn();
    const update = { ids: ['another'], accept };
    const data = createGamesData(database, bucket, async () => update, log);
    await data.ready();
    expect(data.hasGame('example')).toBe(true);
    expect(data.hasGame('another')).toBe(false);
    expect(log).toHaveBeenCalledWith('Games catalog update rejected');
    expect(accept).not.toHaveBeenCalled();
    update.ids.push('example');
    clock.mockReturnValue(2_001);
    await data.ready();
    expect(accept).toHaveBeenCalledOnce();
    expect(data.hasGame('another')).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO games.catalog'), ['["another","example"]']);
  } finally {
    clock.mockRestore();
  }
});

it('does not withdraw or replace an opinion when its marker cannot be written', async () => {
  const { database, bucket, query } = fixture();
  const data = createGamesData(database, bucket, async () => null, () => {});
  await data.ready();
  const date = new Date('2026-12-31T18:05:00Z');
  const prior = { app: 'games', target_kind: 'game', target_id: 'example', account_id: id, rating_id: reference,
    stars: 4, text: 'old', text_state: 'received', text_revision: 1, text_changed_at: date,
    created_at: date, updated_at: date };
  bucket.put = vi.fn(async () => { throw new Error('no write permission'); });
  query.mockResolvedValueOnce({ rows: [prior] });
  await expect(data.opinions.put({ target, accountId: id, stars: 4, text: 'new' }, date.toISOString()))
    .rejects.toThrow('no write permission');
  expect(bucket.put).toHaveBeenCalledWith(`adults/text/${reference}.1`);
  query.mockResolvedValueOnce({ rows: [prior] });
  await expect(data.opinions.withdraw(target, id)).rejects.toThrow('no write permission');
  expect(bucket.put).toHaveBeenCalledWith(`adults/opinion/${reference}`);
  expect(query.mock.calls.some(([sql]) => /INSERT INTO games.feedbacks_ratings|feedbacks_withdraw/u.test(sql))).toBe(false);
});

it('validates the shipped catalog without normalizing game identifiers', () => {
  const list = { schemaVersion: 1, version: '0.2.160', games: ['aligne-4'] };
  expect(readGameIds(JSON.stringify(list))).toEqual(['aligne-4']);
  for (const games of [['ALIGNE'], ['aligne-4', 'aligne-4'], ['a_b']]) {
    expect(() => readGameIds(JSON.stringify({ ...list, games }))).toThrow('Invalid Games catalog');
  }
});

it('passes Games settings only to Games and clears them from the supervisor environment', () => {
  const env = {
    JOINT_FUNCTIONS: 'pages,games,remote', GAMES_DATABASE_URL: 'games-placeholder-dsn',
    GAMES_UNKNOWN: 'ignored', REMOTE_DB_URL: 'remote-placeholder-dsn',
  };
  const { functions: [pages, games, remote] } = takeJointConfig(env);
  expect(games?.env).toEqual({ GAMES_PORT: '8082', GAMES_DATABASE_URL: 'games-placeholder-dsn' });
  expect(pages?.env).not.toHaveProperty('GAMES_DATABASE_URL');
  expect(remote?.env).not.toHaveProperty('GAMES_DATABASE_URL');
  expect(env).not.toHaveProperty('GAMES_DATABASE_URL');
  expect(env).not.toHaveProperty('GAMES_UNKNOWN');
});
