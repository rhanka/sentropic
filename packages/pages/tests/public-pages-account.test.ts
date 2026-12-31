import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { rawBase, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';
import { createPublicPages } from '../server/v1/public-pages.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };

test('a blocked account closes all its public pages at once, and a new sign-in does not unblock it', live, async (t) => {
  const { call, sign, db } = await startReaderStack(t, 'pages_public_account', { PAGES_PUBLIC_BASE: rawBase });
  const pages = createPublicPages({ pool: db, storageScopeId: 'pages-preprod', site, base: rawBase, content: {} as never, log: assert.fail });
  const [owner, admin, other] = [await sign('owner'), await sign('admin'), await sign('other')];
  const publish = (cookie: string) => call('/upload/publish?title=Page', { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: cookie, 'Content-Type': 'text/html' }, body: testHtml });
  const choose = async (id: string, to: string, cookie: string, method = 'POST') =>
    (await call(`/p/${id}/visibility?to=${to}`, { method, headers: { ...sameOrigin(site), Cookie: cookie } })).status;
  const mine: string[] = [];
  for (let i = 0; i < 3; i += 1) mine.push(JSON.parse((await publish(owner)).body).artifactId);
  const theirs = JSON.parse((await publish(other)).body).artifactId;
  for (const id of mine) assert.equal(await choose(id, 'neutral', owner), 303);
  assert.equal(await choose(theirs, 'neutral', other), 303);
  const open = async () => (await Promise.all([...mine, theirs].map(async (id) => !!await pages.publicPage(id))));
  assert.deepEqual(await open(), [true, true, true, true]);

  assert.equal(await choose(mine[0], 'neutral', admin), 404, 'an administrator opens nothing');
  assert.equal(await choose(mine[0], 'private', admin), 303);
  assert.deepEqual(await open(), [false, true, true, true]);
  assert.equal(await choose(mine[1], 'block', other), 400);
  assert.equal(await choose(mine[1], 'block', admin), 303);
  assert.deepEqual(await open(), [false, false, false, true]);
  assert.equal((await db.query('SELECT 1 FROM pages_app.public_pages WHERE artifact_id=ANY($1::uuid[])', [mine])).rowCount, 0);
  assert.deepEqual([...(await pages.openAmong([...mine, theirs])).keys()], [theirs], 'the read tools say the same');
  const closed = await call(`/p/${mine[1]}/visibility?to=private`, { headers: { Cookie: admin } });
  assert.match(closed.body, /<\/svg>Compte bloqué<\/h1>/);
  const shown = await call(`/p/${mine[1]}/visibility?to=block`, { headers: { Cookie: admin } });
  assert.match(shown.body, /<\/svg>Compte bloqué<\/h1><p><strong>Page<\/strong><\/p>/);

  const question = await call(`/p/${mine[1]}/visibility?to=unblock`, { headers: { Cookie: admin } });
  assert.match(question.body, /<\/svg>Débloquer le compte \?<\/h1>/);

  const again = await sign('owner');
  assert.deepEqual(await open(), [false, false, false, true]);
  assert.equal((await publish(again)).status, 403);
  for (const method of ['GET', 'POST']) assert.equal(await choose(mine[0], 'neutral', again, method), 404);
  assert.equal(await choose(mine[1], 'unblock', admin), 303);
  assert.equal(await choose(mine[1], 'unblock', admin), 303, 'the same click again is safe');
  assert.deepEqual(await open(), [false, false, false, true]);
  const owned = async () => {
    const { body } = await call('/api/pages', { headers: { Cookie: again } });
    return new Map((JSON.parse(body) as { id: string; state: string }[]).map(({ id, state }) => [id, state]));
  };
  assert.deepEqual(await owned(), new Map(mine.map((id) => [id, 'private'])));
  const { rows } = await db.query('SELECT action FROM pages_app.access_audit WHERE artifact_id=ANY($1::uuid[]) ORDER BY id', [mine]);
  assert.deepEqual(rows.map(({ action }) => action), ['neutral', 'neutral', 'neutral', 'private', 'block', 'unblock']);
  assert.equal(await choose(mine[1], 'neutral', again), 303);
  assert.deepEqual(await open(), [false, true, false, true]);
  assert.equal((await owned()).get(mine[1]), 'open');

  const own = JSON.parse((await publish(admin)).body).artifactId;
  assert.equal(await choose(own, 'block', admin), 409, 'nobody blocks their own account');
});
