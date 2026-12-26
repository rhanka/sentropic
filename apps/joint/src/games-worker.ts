import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { createGamesApp } from './games/app.ts';
import { catalogSource } from './games/catalog.ts';
import { createGamesData, type GamesDatabase, type GamesQuery } from './games/data.ts';
import { createGamesLogin } from './games/login.ts';
import { bucketMarks } from './games/marks.ts';
import { gamesSettings } from './games/settings.ts';
import type { FromThread, ToThread } from './protocol.ts';

const send = (message: FromThread) => process.send?.(message, () => {});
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
    send({ type: 'refused', reason: 'invalid Games settings' });
    process.disconnect?.();
    return;
  }

  const pool = new pg.Pool({
    connectionString: config.dsn, max: 5, application_name: 'games',
    connectionTimeoutMillis: 3_000, statement_timeout: 3_000, idle_in_transaction_session_timeout: 3_000,
  });
  pool.on('error', () => log('Games idle database connection failed'));
  const s3 = new S3Client({ ...config.s3, maxAttempts: 1 });
  const data = createGamesData(database(pool), bucketMarks(s3, config.bucket), catalogSource(config.catalogPath), log);
  const app = createGamesApp({ publicOrigin: config.publicOrigin, login, data, moderators: config.moderators });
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
  const stop = () => server.close();
  process.on('message', (message: ToThread) => { if (message.type === 'stop') stop(); });
  process.once('disconnect', () => {
    stop();
    server.closeAllConnections();
    process.exit(1);
  });
  server.once('close', () => {
    void Promise.allSettled(active).then(async () => {
      s3.destroy();
      await pool.end();
    }).catch(() => log('Games shutdown failed')).finally(() => { process.channel?.unref(); });
  });
  server.listen(config.port, '0.0.0.0');
  await once(server, 'listening');
  send({ type: 'listening', target: { port: (server.address() as AddressInfo).port, host: new URL(config.publicOrigin).host } });
}

void run().catch(() => {
  log('Games server could not listen');
  process.exit(1);
});
