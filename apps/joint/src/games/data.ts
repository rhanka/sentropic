import { randomUUID } from 'node:crypto';
import { createPostgresFeedbacksStorage, type FeedbacksPgExecutor } from '../../../../packages/cluster-mesh/src/feedbacks/postgres.ts';
import { normalizeFeedbackText } from '../../../../packages/cluster-mesh/src/feedbacks/contract.ts';
import { gamesApp, type Account, type GamesData } from './ports.ts';
import type { Marks } from './marks.ts';

type Values = readonly (string | number | boolean | null)[];
export type GamesQuery = (text: string, values?: Values) => ReturnType<FeedbacksPgExecutor['execute']>;
export type GamesDatabase = {
  query: GamesQuery;
  transaction<T>(work: (query: GamesQuery) => Promise<T>): Promise<T>;
};

type CatalogUpdate = { ids: string[]; accept(): void };
type MarkKind = 'person' | 'opinion' | 'text';
const markKey = /^adults\/(person|opinion|text)\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:\.([1-9][0-9]{0,9}))?$/u;
const feedbacks = (query: GamesQuery) =>
  createPostgresFeedbacksStorage({ schema: 'games', executor: { execute: ({ text, values }) => query(text, values) } });

export function createGamesData(db: GamesDatabase, marks: Marks, readCatalog: () => Promise<CatalogUpdate | null>,
  log: (message: string) => void): GamesData {
  const opinions = feedbacks(db.query);
  let replay = true;
  let catalog: Set<string> | undefined;
  let nextProbe = 0;
  let rejectedCatalog = false;

  async function erasePerson(query: GamesQuery, id: string) {
    await feedbacks(query).eraseAccount(id, gamesApp);
    await query('DELETE FROM games.adults WHERE id = $1', [id]);
  }

  async function applyMark(query: GamesQuery, key: string) {
    const match = markKey.exec(key);
    if (!match) throw new Error('Invalid Games erasure mark');
    const [, kind, id, revision] = match;
    if (!id || (kind === 'text') !== (revision !== undefined) || Number(revision) >= 2_147_483_647) {
      throw new Error('Invalid Games erasure mark');
    }
    if (kind === 'person') {
      await erasePerson(query, id);
    } else if (kind === 'opinion') {
      await query('DELETE FROM games.feedbacks_ratings WHERE app = $1 AND rating_id = $2', [gamesApp, id]);
    } else {
      await query('DELETE FROM games.feedbacks_decisions WHERE app = $1 AND rating_id = $2 AND revision <= $3',
        [gamesApp, id, Number(revision)]);
      await query(`UPDATE games.feedbacks_ratings SET text = NULL, text_state = NULL,
        text_changed_at = NULL, text_revision = $3::int + 1
        WHERE app = $1 AND rating_id = $2 AND text_revision <= $3`, [gamesApp, id, Number(revision)]);
    }
  }

  async function markThen<T>(kind: MarkKind, id: string, work: () => Promise<T>): Promise<T> {
    replay = true;
    // A timeout can leave the marker stored. Keep serving closed until the next replay.
    await marks.put(`adults/${kind}/${id}`);
    const result = await work();
    replay = false;
    return result;
  }

  async function refreshCatalog() {
    if (!catalog) {
      const stored = await db.query('SELECT ids FROM games.catalog WHERE singleton');
      if (stored.rows[0]) catalog = new Set(stored.rows[0].ids as string[]);
    }
    let incoming: CatalogUpdate | null;
    try {
      incoming = await readCatalog();
      if (incoming && catalog) {
        const next = new Set(incoming.ids);
        if ([...catalog].some((id) => !next.has(id))) throw new Error('Non-monotonic Games catalog');
      }
    } catch {
      if (!rejectedCatalog) log('Games catalog update rejected');
      rejectedCatalog = true;
      if (!catalog) throw new Error('Games catalog unavailable');
      return;
    }
    rejectedCatalog = false;
    if (incoming) {
      await db.query(`INSERT INTO games.catalog (singleton, ids) VALUES (true, $1::jsonb)
        ON CONFLICT (singleton) DO UPDATE SET ids = EXCLUDED.ids`, [JSON.stringify(incoming.ids)]);
      catalog = new Set(incoming.ids);
      incoming.accept();
    }
    if (!catalog) throw new Error('Games catalog unavailable');
  }

  return {
    async ready() {
      const now = Date.now();
      if (replay || now >= nextProbe) {
        await db.query(`SELECT a.id, r.rating_id, d.id, f.lock_id
          FROM games.adults a, games.feedbacks_ratings r, games.feedbacks_decisions d, games.feedbacks_apps f LIMIT 0`);
        if (replay) {
          for await (const key of marks.list()) await db.transaction((query) => applyMark(query, key));
          replay = false;
        } else {
          await marks.check();
        }
        await refreshCatalog();
        nextProbe = now + 2_000;
      }
    },
    async find(userId) {
      const result = await db.query('SELECT id, age FROM games.adults WHERE subject = $1', [userId]);
      const row = result.rows[0];
      if (!row) return null;
      if (typeof row.id !== 'string' || (row.age !== 'declared' && row.age !== 'verified')) {
        throw new Error('Invalid Games account');
      }
      return { id: row.id, age: row.age };
    },
    async declare(userId) {
      const result = await db.query(`INSERT INTO games.adults (subject, id, age) VALUES ($1, $2, 'declared')
        ON CONFLICT (subject) DO UPDATE SET subject = EXCLUDED.subject RETURNING id, age`, [userId, randomUUID()]);
      return result.rows[0] as Account;
    },
    erase: (account) => markThen('person', account.id, () => db.transaction((query) => erasePerson(query, account.id))),
    hasGame: (id) => catalog?.has(id) ?? false,
    opinions: {
      ...opinions,
      async put(input, now) {
        const text = normalizeFeedbackText(input.text);
        const prior = text === undefined ? null : await opinions.getOwn(input.target, input.accountId);
        if (!prior || prior.text === null || prior.text === text) return opinions.put(input, now);
        return markThen('text', `${prior.reference}.${prior.textRevision}`, () => opinions.put(input, now));
      },
      async withdraw(target, accountId) {
        const prior = await opinions.getOwn(target, accountId);
        if (!prior) return false;
        return markThen('opinion', prior.reference, () => opinions.withdraw(target, accountId));
      },
    },
  };
}
