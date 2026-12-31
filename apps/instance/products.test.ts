import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readBindings } from './bindings.ts';
import { parseConfig } from './config.ts';

const example = (tier = 'preproduction') => readFile(new URL('./examples/' + tier + '.json', import.meta.url), 'utf8');
test('both tier examples enforce their resource ceilings and closed product contracts', async () => {
  for (const tier of ['preproduction', 'production']) {
    const raw = await example(tier);
    const { host, modules: [local, worker] } = parseConfig(raw);
    assert.deepEqual(host.requests, { cpuMilli: 100, memoryMi: 128 });
    assert.deepEqual(worker.requests, { cpuMilli: 100, memoryMi: 192 });
    // One pod, a backup and the databases share the production quota of 2 CPU and 2 GiB.
    assert.ok(host.cpuMilli + worker.limits.cpuMilli <= 800 && host.memoryMi + worker.limits.memoryMi <= 832);
    assert.equal(worker.relay?.socketPath, '/run/instance/slots/site/http.sock');
    assert.equal(local.relay, undefined);
    type Budget = { cpuMilli: number; memoryMi: number };
    type Data = { host: { requests: Budget }; modules: {
      requests: Budget; limits: Record<string, number>; options: Record<string, string>; bindings: Record<string, string>
    }[] };
    const changes: ((config: Data) => void)[] = [
      config => config.host.requests.memoryMi = 257,
      config => config.modules[1].requests.cpuMilli = 301,
      config => config.modules[1].limits.connections = 97,
      config => config.modules[1].limits.bufferKiB = 65,
      config => config.modules[1].options.DATABASE_URL = 'sensitive',
      config => config.modules[0].options.REMOTE_DB_URL_REF = 'sensitive',
      config => config.modules[0].options.REMOTE_AUTH_ALLOWED_USER_IDS = 'sensitive',
      config => config.modules[0].bindings.identity = 'sensitive',
      config => config.modules[1].options.ADMIN_EMAILS = 'sensitive',
      config => config.modules[0].bindings.database = '../sensitive',
      config => Object.assign(config.modules[0], { mode: 'worker', limits: config.modules[1].limits }),
      config => Object.assign(config.modules[1], { mode: 'local', limits: config.modules[0].limits }),
    ];
    for (const mutate of changes) {
      const data = JSON.parse(raw);
      mutate(data);
      assert.throws(() => parseConfig(JSON.stringify(data)), /^Error: invalid (?!.*sensitive)/);
    }
  }
});

test('bindings reject missing, extra and non-file keys without exposing paths or values', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bindings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const slot = parseConfig(await example()).modules[0];
  const dir = join(root, slot.bindings.session);
  const read = () => readBindings(slot, { session: ['KEY'] }, root);
  await mkdir(dir);
  await assert.rejects(read, { message: 'invalid binding file KEY' });
  await writeFile(join(dir, 'KEY'), 'sensitive');
  const before = process.env.KEY;
  assert.equal((await read()).get('KEY'), 'sensitive');
  assert.equal(process.env.KEY, before);
  await writeFile(join(dir, 'EXTRA'), 'sensitive');
  await assert.rejects(read, { message: 'invalid binding file EXTRA' });
  await mkdir(join(dir, 'DIRECTORY'));
  await assert.rejects(readBindings(slot, { session: ['KEY', 'EXTRA', 'DIRECTORY'] }, root),
    { message: 'invalid binding file DIRECTORY' });
});

test('Kubernetes key symlinks must resolve within the active revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'projection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const slot = parseConfig(await example()).modules[0];
  const dir = join(root, slot.bindings.session);
  await mkdir(join(dir, '..2026_revision'), { recursive: true });
  await writeFile(join(dir, '..2026_revision', 'KEY'), 'example');
  await symlink('..2026_revision', join(dir, '..data'));
  await symlink('..data/KEY', join(dir, 'KEY'));
  assert.equal((await readBindings(slot, { session: ['KEY'] }, root)).get('KEY'), 'example');
  await symlink('../elsewhere', join(dir, 'OTHER'));
  await assert.rejects(readBindings(slot, { session: ['KEY', 'OTHER'] }, root), { message: 'invalid binding file OTHER' });
});

test('each single-product configuration reaches only its own lazy import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lazy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const seen: string[] = [];
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const product = specifier.match(/packages\/(pages|remote)\//);
      if (!product) return next(specifier, context);
      seen.push(product[1]);
      throw Error('selected');
    }
  });
  t.after(() => hook.deregister());
  for (const use of ['pages', 'remote']) {
    const data = JSON.parse(await example());
    data.modules = data.modules.filter((m: { use: string }) => m.use === use);
    data.migrations = data.migrations.filter((m: { id: string }) => m.id === data.modules[0].id);
    const [slot] = parseConfig(JSON.stringify(data)).modules;
    assert.deepEqual(seen, []);
    if (slot.entry.worker) {
      const files = {
        session: ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'],
        comments: ['COMMENTS_CURSOR_KEY'], admin: ['ADMIN_EMAILS'],
        database: ['DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID'],
        storage: ['ENDPOINT', 'REGION', 'BUCKET', 'WRITER_ACCESS_KEY', 'WRITER_SECRET_KEY', 'READER_ACCESS_KEY', 'READER_SECRET_KEY'].map(k => 'PAGES_V1_S3_' + k),
      };
      for (const [key, names] of Object.entries(files)) {
        const dir = join(root, slot.bindings[key]);
        await mkdir(dir);
        for (const name of names) await writeFile(join(dir, name), 'fixture');
      }
      await assert.rejects(slot.entry.worker(slot, root), /selected/);
    } else await assert.rejects(slot.entry.load(), /selected/);
    assert.deepEqual(seen.splice(0), [use]);
  }
});

test('the real pages entry writes only fixed files lines and log stays empty', async t => {
  const root = await mkdtemp(join(tmpdir(), 'report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const standin = join(root, 'standin.mjs');
  await writeFile(standin, `
    export const parsePagesOptions = (env) => env;
    export function createPagesService(_options, deps) {
      deps.log('must not reach stdout');
      deps.report({ kind: 'survey', files: 2, ok: 1, utf16: 1, no_text: 0, unread: 0, names: ['content-type', 'other'] });
      deps.report({ kind: 'digest', digest: '0123456789ab' });
      deps.report({ kind: 'digest', digest: 'SECRETVALUE!' });
      deps.report({ kind: 'no-place', pageId: '123e4567-e89b-42d3-a456-426614174000', reason: 'utf-16', current: true });
      deps.report({ kind: 'no-place', pageId: 'not-a-page', reason: 'no-text', current: false });
      deps.report({ kind: 'store-header', name: 'x-new-header' });
      deps.report({ kind: 'store-header', name: 'Bad Name' });
      deps.report({ kind: 'unknown', text: 'must not reach stdout' });
      deps.report({ kind: 'survey', files: 1, ok: 1, utf16: 0, no_text: 0, unread: 0, names: ['Bad_Name'] });
      return {};
    }
  `);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (!specifier.includes('packages/pages/server/app.ts')) return next(specifier, context);
      return { url: pathToFileURL(standin).href, shortCircuit: true };
    }
  });
  t.after(() => hook.deregister());
  const data = JSON.parse(await example());
  data.modules = data.modules.filter((m: { use: string }) => m.use === 'pages');
  data.migrations = data.migrations.filter((m: { id: string }) => m.id === data.modules[0].id);
  const [slot] = parseConfig(JSON.stringify(data)).modules;
  const files = {
    session: ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'],
    comments: ['COMMENTS_CURSOR_KEY'], admin: ['ADMIN_EMAILS'],
    database: ['DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID'],
    storage: ['ENDPOINT', 'REGION', 'BUCKET', 'WRITER_ACCESS_KEY', 'WRITER_SECRET_KEY', 'READER_ACCESS_KEY', 'READER_SECRET_KEY'].map(k => 'PAGES_V1_S3_' + k),
  };
  for (const [key, names] of Object.entries(files)) {
    const dir = join(root, slot.bindings[key]);
    await mkdir(dir);
    for (const name of names) await writeFile(join(dir, name), 'fixture');
  }
  const chunks: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: unknown) => { chunks.push(String(chunk)); return true; }) as typeof write;
  try {
    await slot.entry.worker!(slot, root);
  } finally {
    process.stdout.write = write;
  }
  const lines = chunks.join('').split('\n').filter(Boolean);
  assert.equal(lines.length, 4, chunks.join(''));
  for (const line of lines) assert.ok(line.startsWith('{"event":"files","kind":'), line);
  assert.deepEqual(lines.map(line => JSON.parse(line)), [
    { event: 'files', kind: 'survey', files: 2, ok: 1, utf16: 1, no_text: 0, unread: 0, names: ['content-type', 'other'] },
    { event: 'files', kind: 'digest', digest: '0123456789ab' },
    { event: 'files', kind: 'no-place', pageId: '123e4567-e89b-42d3-a456-426614174000', reason: 'utf-16', current: true },
    { event: 'files', kind: 'store-header', name: 'x-new-header' },
  ]);
  assert.ok(!chunks.join('').includes('must not'));
  assert.ok(!chunks.join('').includes('SECRET'));
});
