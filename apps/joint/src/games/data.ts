import { randomUUID } from 'node:crypto';
import { createPostgresFeedbacksStorage, type FeedbacksPgExecutor } from '../../../../packages/cluster-mesh/src/feedbacks/postgres.ts';
import { FeedbackError, normalizeFeedbackText } from '../../../../packages/cluster-mesh/src/feedbacks/contract.ts';
import { GamesUnavailable, gamesApp, type Account, type GamesData } from './ports.ts';
import type { Marks } from './marks.ts';

type Values = readonly (string | number | boolean | null)[];
export type GamesQuery = (text: string, values?: Values) => ReturnType<FeedbacksPgExecutor['execute']>;
export type GamesDatabase = {
  query: GamesQuery;
  transaction<T>(work: (query: GamesQuery) => Promise<T>): Promise<T>;
};
export const gamesDatabaseTimeouts = {
  connectionTimeoutMillis: 3_000,
  statement_timeout: 3_000,
  idle_in_transaction_session_timeout: 3_000,
  query_timeout: 4_000,
};

type CatalogUpdate = { ids: string[]; accept(): void };
type MarkKind = 'person' | 'opinion' | 'text';
const markKey = /^adults\/(person|opinion|text)\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:\.([1-9][0-9]{0,9}))?$/u;
const feedbacks = (query: GamesQuery) =>
  createPostgresFeedbacksStorage({ schema: 'games', executor: { execute: ({ text, values }) => query(text, values) } });

export function createGamesData(db: GamesDatabase, marks: Marks, readCatalog: () => Promise<CatalogUpdate | null>,
  log: (message: string) => void): GamesData {
  const opinions = feedbacks(db.query);
  let epoch: string | undefined;
  let replay = true;
  let replayAfter: string | undefined;
  let pendingMark: { key: string; stored: boolean } | undefined;
  let recovery: Promise<void> | undefined;
  let retryAfter = 0;
  let writeTail = Promise.resolve();
  let queued = 0;
  let writing = false;
  let catalog: Set<string> | undefined;
  let nextProbe = 0;
  let rejectedCatalog = false;
  let probe: Promise<void> | undefined;

  async function erasePerson(query: GamesQuery, id: string) {
    await feedbacks(query).eraseAccount(id, gamesApp);
    await query('DELETE FROM games.adults WHERE id = $1', [id]);
  }

  async function applyMark(key: string, scanEpoch?: string) {
    const match = markKey.exec(key);
    const [, kind, id, revision] = match ?? [];
    if (!id || (kind === 'text') !== (revision !== undefined) || Number(revision) >= 2_147_483_647) {
      log('Games ignored an unrecognized erasure key');
      return;
    }
    await db.transaction(async (query) => {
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
      if (scanEpoch) {
        await query('UPDATE games.restore_epoch SET replay_epoch = $1, replay_after = $2 WHERE singleton', [scanEpoch, key]);
      }
    });
  }

  async function markThen<T>(kind: MarkKind, id: string, work: (query: GamesQuery) => Promise<T>): Promise<T> {
    const mark = { key: `adults/${kind}/${id}`, stored: false };
    try {
      await marks.put(mark.key);
      mark.stored = true;
      return await db.transaction(work);
    } catch (error) {
      // A timed-out PUT may have reached the bucket. Recover just this key.
      pendingMark = mark;
      log('Games marked write failed');
      throw error;
    }
  }

  async function databaseState() {
    // The restore nonce handles explicit cutovers. Relation files change on
    // drop/recreate and TRUNCATE. The postmaster timestamp covers physical restores.
    const { rows } = await db.query(`SELECT json_build_array(nonce, pg_postmaster_start_time(),
      pg_relation_filenode('games.adults'), pg_relation_filenode('games.feedbacks_ratings'),
      pg_relation_filenode('games.feedbacks_decisions'), pg_relation_filenode('games.feedbacks_apps'))::text AS epoch,
      replay_epoch, replay_after
      FROM games.restore_epoch WHERE singleton`);
    const row = rows[0];
    if (typeof row?.epoch !== 'string') throw new Error('Games database epoch unavailable');
    const after = row.replay_epoch === row.epoch && typeof row.replay_after === 'string' ? row.replay_after : undefined;
    return { epoch: row.epoch, after };
  }

  async function recover(expectedEpoch: string) {
    if (replay) {
      for await (const key of marks.list(replayAfter)) {
        await applyMark(key, expectedEpoch);
        replayAfter = key;
      }
      // A logical restore can carry an xid8 from a different cluster.
      await db.query(`UPDATE games.feedbacks_apps SET last_erasure = pg_current_xact_id()
        WHERE app = $1 AND last_erasure >= pg_current_xact_id()`, [gamesApp]);
    }
    if (pendingMark && (pendingMark.stored || await marks.has(pendingMark.key))) await applyMark(pendingMark.key);
    if ((await databaseState()).epoch !== expectedEpoch) throw new GamesUnavailable();
    if (replay) {
      await db.query('UPDATE games.restore_epoch SET replay_epoch = NULL, replay_after = NULL WHERE replay_epoch = $1', [expectedEpoch]);
    }
    replay = false;
    replayAfter = undefined;
    pendingMark = undefined;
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

  async function ready(waitForRecovery = true) {
    if (recovery && !waitForRecovery) throw new GamesUnavailable();
    if (recovery) {
      await recovery;
      return;
    }
    const { epoch: current, after } = await databaseState();
    if (!recovery && current !== epoch) {
      epoch = current;
      replay = true;
      replayAfter = after;
      catalog = undefined;
      nextProbe = 0;
      retryAfter = 0;
    }
    if (!recovery && (replay || pendingMark)) {
      if (writing) throw new GamesUnavailable();
      if (!waitForRecovery && Date.now() < retryAfter) throw new GamesUnavailable();
      recovery = recover(current).catch((error: unknown) => {
        retryAfter = Date.now() + 2_000;
        log('Games erasure recovery failed');
        throw error;
      }).finally(() => { recovery = undefined; });
      // Requests can fail fast while recovery runs independently.
      void recovery.catch(() => {});
    }
    if (recovery) {
      if (!waitForRecovery) throw new GamesUnavailable();
      await recovery;
    }
    const now = Date.now();
    if (!probe && (now >= nextProbe || !catalog)) {
      probe = marks.check().then(refreshCatalog).then(() => {
        nextProbe = now + 2_000;
      }).finally(() => { probe = undefined; });
    }
    await probe;
    if (replay || pendingMark || current !== epoch) throw new GamesUnavailable();
  }

  async function write<T>(work: () => Promise<T>): Promise<T> {
    if (queued >= 32) throw new GamesUnavailable();
    queued++;
    const before = writeTail;
    let release!: () => void;
    writeTail = new Promise<void>((resolve) => { release = resolve; });
    try {
      await before;
      // Recovery may have started since this request read its body.
      if ((await databaseState()).epoch !== epoch || replay || pendingMark) throw new GamesUnavailable();
      writing = true;
      return await work();
    } finally {
      writing = false;
      queued--;
      release();
    }
  }
  async function requireAdult(accountId: string) {
    const result = await db.query('SELECT id FROM games.adults WHERE id = $1', [accountId]);
    if (!result.rows[0]) throw new FeedbackError('adult_required', 403);
  }

  return {
    ready,
    async find(userId) {
      const result = await db.query('SELECT id, age FROM games.adults WHERE subject = $1', [userId]);
      const row = result.rows[0];
      if (!row) return null;
      if (typeof row.id !== 'string' || (row.age !== 'declared' && row.age !== 'verified')) {
        throw new Error('Invalid Games account');
      }
      return { id: row.id, age: row.age };
    },
    declare: (userId) => write(async () => {
      const result = await db.query(`INSERT INTO games.adults (subject, id, age) VALUES ($1, $2, 'declared')
        ON CONFLICT (subject) DO UPDATE SET subject = EXCLUDED.subject RETURNING id, age`, [userId, randomUUID()]);
      return result.rows[0] as Account;
    }),
    erase: (account) => write(() => markThen('person', account.id, (query) => erasePerson(query, account.id))),
    hasGame: (id) => catalog?.has(id) ?? false,
    opinions: {
      ...opinions,
      put: (input, now) => write(async () => {
        await requireAdult(input.accountId);
        const text = normalizeFeedbackText(input.text);
        const prior = text === undefined ? null : await opinions.getOwn(input.target, input.accountId);
        if (!prior || prior.text === null || prior.text === text) return opinions.put(input, now);
        return markThen('text', `${prior.reference}.${prior.revision}`, (query) => feedbacks(query).put(input, now));
      }),
      withdraw: (target, accountId) => write(async () => {
        await requireAdult(accountId);
        const prior = await opinions.getOwn(target, accountId);
        if (!prior) return false;
        return markThen('opinion', prior.reference, (query) => feedbacks(query).withdraw(target, accountId));
      }),
    },
  };
}
