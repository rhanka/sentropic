import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { openPagesComments } from '../server/comments/comments.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { COMMENTS_LAYOUT, applyCommentsMigrations, commentsHostIdentity } from '../server/comments/migrate.ts';
import { readReceipts, type HostSession } from '../server/v1/migrations/host-history.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';

const requireNested = createRequire(new URL('../server/comments/package.json', import.meta.url).href);
interface RawPool { query(text: string): Promise<unknown>; end(): Promise<void>; }

test('comments layout matches CP0 D6 and the host migration creates both schemas', () => {
  assert.equal(COMMENTS_LAYOUT.dataSchema, 'cluster_mesh');
  assert.equal(COMMENTS_LAYOUT.projectionSchemas.comments, 'cluster_mesh');
  assert.equal(COMMENTS_LAYOUT.outboxSchema, 'cluster_mesh_outbox');
  const sql = readFileSync(new URL('../server/v1/migrations/0003_comments_layout.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS cluster_mesh;/);
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS cluster_mesh_outbox;/);
  const host = commentsHostIdentity();
  assert.equal(host.id, 'pages_app/0003_comments_layout.sql');
  assert.match(host.checksum, /^[0-9a-f]{64}$/);
});

test('live PostgreSQL 17 writes one receipt per asset, a second run writes none', { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async (t) => {
  const { Pool } = requireNested('pg') as { Pool: new (options: unknown) => RawPool };
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 2000 });
  try {
    const sqlOf = (filename: string): string => readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8');
    const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) => ({ filename, sql: sqlOf(filename) }));
    await pool.query(sqlOf('0001_ledger.sql'));
    await pool.query(buildInstallScript('pages_app', entries));
    const { driver, close } = createCommentsPgDriver(process.env.DATABASE_URL);
    try {
      const count = (): Promise<number> => driver.transaction(
        { isolation: 'serializable', readOnly: true, deadlineMs: 10000 },
        (s) => readReceipts(s as unknown as HostSession).then((r) => r.length),
      );
      await applyCommentsMigrations(driver);
      assert.equal(await count(), 15);
      await applyCommentsMigrations(driver);
      assert.equal(await count(), 15);
    } finally { await close(); }
  } finally { await pool.end(); }

  await t.test('W-MA2-1 should install operational comments services and forward inside an issued context', async (t) => {
    const registeredAt = 1717000000123;
    const ports = { capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' as const },
      decisions: { resolve: async () => null } };
    const comments = openPagesComments({ PAGES_COMMENTS: 'on', DATABASE_URL: process.env.DATABASE_URL,
      COMMENTS_CURSOR_KEY: '03'.repeat(32) }, ports, { clock: { now: () => registeredAt } });
    t.after(comments.close);
    assert.ok(comments.opened, 'enabled comments must retain the opened runtime');
    const { storageRoot, module, router, fetch } = await comments.opened;
    const principalId = 'a'.repeat(64);
    const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${principalId}` };
    const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: randomUUID() };
    const grant = { token: `pages:test:${resource.id}`, moduleId: 'comments', scope, principalId,
      operations: ['read', 'write'], issuer: 'pages', authorityRevision: '1', policyRevision: '1',
      moduleAuthority: null, lifetime: { kind: 'invocation', invocationId: resource.id } } as const;
    await storageRoot.bindNew(grant);
    const annotationId = randomUUID();
    const selection = { kind: 'annotation-revisions', annotationId } as const;
    const { services } = module;
    const within = <T>(operation: () => Promise<T>) => module.withContext(grant, operation);
    let created: Awaited<ReturnType<typeof services.revise>> | undefined;
    await t.test('revise stamps the annotation with the numeric services clock', async () => {
      created = await within(() => services.revise({ scope, kind: 'annotation', decisionRef: '',
        expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: `annotation:${annotationId}:1`,
        content: { annotationId, primary: { resource, source: { variant: 'observed', sourceVersion: randomUUID(), evidence: 'reader-consent' } },
          secondary: [], visualAnchors: [], body: { text: 'pin', codec: { format: 'plain', codecId: 'plain-v1',
            specDigest: 'plain-spec-digest-v1', extensions: [] } },
          provenance: { attribution: { variant: 'human', assertionClass: 'self-declared', evidence: 'user-account' } } },
      }));
      assert.deepEqual(created.provenance.registration, { principal: principalId, registeredAt });
    });
    await t.test('read returns the stored head', async () => {
      const head = await within(() => services.read({ scope, selection }));
      assert.ok(created);
      assert.deepEqual(head, created);
    });
    await t.test('listByResource includes the stored head in its envelope', async () => {
      const listing = await within(() => services.listByResource({ scope, resource }));
      assert.deepEqual(listing, { records: [created], states: [{ archived: false }], nextCursor: null });
    });
    const request = new Request(`http://pages.test/annotations/${annotationId}`);
    assert.equal((await router.fetch(request)).status, 401);
    const response = await fetch(grant, request);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), created);
  });
});
