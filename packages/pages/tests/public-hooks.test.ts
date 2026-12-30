// What the storage of the pages tells to the pages open to everyone, without a database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { openPagesArtifacts } from '../server/v1/artifacts.ts';

const env = {
  PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', OIDC_ISSUER: 'https://idp.example.test', READER_TICKET_HMAC_KEY: '02'.repeat(32),
  PAGES_ARTIFACTS: 'on', DATABASE_URL: 'postgres://localhost/pages', PAGES_V0_IMPORT_DIGEST: 'ab'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: randomUUID(),
  ...Object.fromEntries(['ENDPOINT', 'REGION', 'BUCKET', 'WRITER_ACCESS_KEY', 'WRITER_SECRET_KEY', 'READER_ACCESS_KEY', 'READER_SECRET_KEY']
    .map((name) => ['PAGES_V1_S3_' + name, name === 'ENDPOINT' ? 'http://storage.example.test' : 'test'])),
};
const settle = async () => { for (let i = 0; i < 50; i += 1) await new Promise(setImmediate); };

test('each minute one run at a time, and the end waits for it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [], rowCount: 1 }));
  for (const mode of ['readonly', 'on']) {
    const host = openPagesArtifacts({ ...env, PAGES_ARTIFACTS: mode }, () => {})!;
    const state = { runs: 0, stopped: 0, end: () => {} };
    host.readerHost.publications({ after: async () => {}, async stop() { state.stopped += 1; state.end(); },
      everyMinute() { state.runs += 1; return new Promise((resolve) => { state.end = resolve; }); } });
    for (const runs of [1, 1]) {
      t.mock.timers.tick(60_000);
      await settle();
      assert.equal(state.runs, mode === 'on' ? runs : 0, mode);
    }
    state.end();
    await settle();
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(state.runs, mode === 'on' ? 2 : 0, mode);
    await host.close();
    assert.equal(state.stopped, 1);
  }
});
