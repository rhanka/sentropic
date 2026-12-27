// SPDX-License-Identifier: Apache-2.0

import { once } from 'node:events';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { createGamesApp } from './games/app.ts';
import { catalogSource } from './games/catalog.ts';
import { createGamesData, gamesDatabaseTimeouts, type GamesDatabase, type GamesQuery } from './games/data.ts';
import { createGamesLogin } from './games/login.ts';
import { bucketMarks } from './games/marks.ts';
import { gamesSettings } from './games/settings.ts';
const log = (message: string) => process.stderr.write(message + '\n');

function database(pool: pg.Pool): GamesDatabase {
  const execute = (client: pg.Pool | pg.PoolClient): GamesQuery =>
    (text, values = []) => client.query(text, [...values]);
  return {
    query: execute(pool),
    async transaction(work) {
      const client = await pool.connect();
      let releaseError: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await work(execute(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); }
        catch { releaseError = new Error('Games rollback failed'); }
        throw error;
      } finally {
        client.release(releaseError);
      }
    },
  };
}

async function run() {
  let config: ReturnType<typeof gamesSettings>;
  let login: ReturnType<typeof createGamesLogin>;
  try {
    config = gamesSettings(process.env);
    login = createGamesLogin({
      ...config.login, fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(3_000) }),
    });
  } catch {
    log('Games settings refused');
    process.exitCode = 1;
    return;
  }

  const pool = new pg.Pool({
    connectionString: config.dsn, max: 5, application_name: 'games',
    ...gamesDatabaseTimeouts,
  });
  pool.on('error', () => log('Games idle database connection failed'));
  const s3 = new S3Client({ ...config.s3, maxAttempts: 1 });
  const data = createGamesData(database(pool), bucketMarks(s3, config.bucket), catalogSource(config.catalogPath), log);
  const app = createGamesApp({ publicOrigin: config.publicOrigin, login, data, moderators: config.moderators, log });
  const requestListener = getRequestListener(app.fetch, { overrideGlobalObjects: false });
  const active = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    const request = requestListener(req, res).finally(() => { active.delete(request); });
    active.add(request);
    void request.catch(() => {
      log('Games response failed');
      res.destroy();
    });
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      log('Games shutdown deadline exceeded');
      process.exit(1);
    }, 15_000);
    server.close((error) => {
      void Promise.allSettled(active).then(async () => {
        await data.drain();
        await pool.end();
        if (error) throw error;
      }).catch(() => {
        log('Games shutdown failed');
        process.exitCode = 1;
      }).finally(() => {
        s3.destroy();
        clearTimeout(deadline);
      });
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  server.listen(config.port, '0.0.0.0');
  await once(server, 'listening');
}

void run().catch(() => {
  log('Games server could not listen');
  process.exit(1);
});
