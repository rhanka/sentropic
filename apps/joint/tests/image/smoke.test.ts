import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { call, comment, fromPages, ports, publish, startStack } from './fixtures/stack.ts';

type Entry = { path: string; type: string; mode: number; uid: number; gid: number; elf?: boolean; content?: string };
type Image = { RootFS: { Layers: string[] }; Config: { User: string; Entrypoint: string[]; Cmd: string[]; Labels: Record<string, string> } };

const image = (side: string) => (JSON.parse(readFileSync(`/run-dir/${side}-image.json`, 'utf8')) as Image[])[0]!;
const files = (side: string) => new Map(readFileSync(`/run-dir/${side}-files.jsonl`, 'utf8').trim().split('\n')
  .map((line) => JSON.parse(line) as Entry).map((entry) => [entry.path, entry]));
const joint = files('joint');
const remote = files('remote');

test('the published Remote image is the base, and none of its files changed', () => {
  const layers = image('remote').RootFS.Layers;
  assert.deepEqual(image('joint').RootFS.Layers.slice(0, layers.length), layers);
  assert.ok(remote.has('/app/src/main.ts') && remote.has('/app/node_modules/@sentropic/cluster-mesh/package.json'));
  for (const [path, entry] of remote) assert.deepEqual(joint.get(path), entry, path);
  const added = [...joint.keys()].filter((path) => !remote.has(path) && path !== '/srv' && !path.startsWith('/srv/'));
  assert.deepEqual(added, [], 'the joint image adds files under /srv only');
});

test('the image has no shell, no package manager and no promzard (CVE-2026-127109)', () => {
  const refused = new Set(['sh', 'bash', 'ash', 'dash', 'zsh', 'ksh', 'busybox', 'toybox', 'apk', 'npm', 'npx', 'corepack', 'yarn', 'pnpm']);
  const paths = [...joint.values()];
  assert.deepEqual(paths.filter(({ path, type }) => type !== 'directory' && refused.has(basename(path))).map(({ path }) => path), []);
  assert.deepEqual(paths.filter(({ path }) => /\/node_modules\/(?:npm|promzard)(?:\/|$)/u.test(path)).map(({ path }) => path), []);
  const programs = paths.filter(({ path, elf, mode }) => elf && mode & 0o111 && !/\.so(?:\.|$)/u.test(path)).map(({ path }) => path);
  // Both come from the runtime base of Remote; ldconfig belongs to its C library.
  assert.deepEqual(programs, ['/usr/bin/ldconfig', '/usr/bin/node']);
});

test('every file of Pages and of the program is there, owned by root and readable by the pod', () => {
  const sources = { '/srv/pages/server': 'packages/pages/server', '/srv/pages/core': 'packages/pages/core',
    '/srv/joint/src': 'apps/joint/src' };
  for (const [target, source] of Object.entries(sources)) {
    const expected = readdirSync(join('/repo', source), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(join('/repo', source).length))
      .filter((path) => !path.includes('/node_modules/')).sort();
    const shipped = [...joint.values()].filter(({ path, type }) => type === 'file' && path.startsWith(target + '/') &&
      !path.includes('/node_modules/')).map(({ path }) => path.slice(target.length)).sort();
    assert.ok(expected.length > 0, source);
    assert.deepEqual(shipped, expected, target);
    for (const path of expected) {
      const digest = createHash('sha256').update(readFileSync(join('/repo', source, path))).digest('hex');
      assert.equal(joint.get(target + path)!.content, digest, target + path);
    }
  }
  for (const path of ['shell/svelte/host.ts', 'dist/shell.js', 'dist/shell.css', 'dist/favicon.ico', 'dist/SENT-logo-squared.svg', 'package.json']) {
    assert.ok(joint.has('/srv/pages/' + path), path);
  }
  for (const { path, type, mode, uid, gid } of joint.values()) {
    if (!path.startsWith('/srv') || type === 'link') continue;
    assert.deepEqual([uid, gid], [0, 0], path);
    assert.equal(mode & 0o004, 0o004, `${path} is readable by everyone`);
    assert.equal(mode & 0o002, 0, `${path} is not writable by everyone`);
  }
});

/** Every installed copy of a package in one function tree, nested ones included. */
const installed = (tree: string, name: string) => [...joint.keys()]
  .filter((path) => path.startsWith(tree) && path.endsWith(`/node_modules/${name}/package.json`))
  .map((path) => `${path} ${JSON.parse(readFileSync(path, 'utf8')).version}`);

// Each function keeps the version of its own lock, as when they run in separate pods.
test('each function tree holds one cluster-mesh, at the version of its lock', () => {
  for (const [tree, version] of [['/app', '0.54.0'], ['/srv/pages', '0.45.0']]) {
    assert.deepEqual(installed(tree + '/', '@sentropic/cluster-mesh'),
      [`${tree}/node_modules/@sentropic/cluster-mesh/package.json ${version}`]);
  }
});

// Production versions. The root workspace lock resolves both packages differently.
test('Pages is installed from its own lock, with a single @sentropic/comments', () => {
  const root = '/srv/pages/node_modules/';
  assert.deepEqual(installed('/srv/pages/', '@hono/node-server'), [root + '@hono/node-server/package.json 2.1.13']);
  // A peer of the design system, which is a production dependency.
  assert.deepEqual(installed('/srv/pages/', 'svelte'), [root + 'svelte/package.json 5.59.1']);
  assert.equal(installed('/srv/pages/', '@sentropic/comments').length, 1);
  const reached = ['/srv/pages/server/app.ts', '/srv/pages/server/comments/comments.ts', root + '@sentropic/cluster-mesh/dist/index.js']
    .map((from) => findPackageJSON('@sentropic/comments', from));
  assert.deepEqual([...new Set(reached)], [root + '@sentropic/comments/package.json']);
});

test('Pages and the program cannot load a package of Remote', () => {
  const packages = [...remote.values()].map(({ path }) => /^\/app\/node_modules\/((?:@[^/]+\/)?[^/.@][^/]*)\/package\.json$/u.exec(path)?.[1])
    .filter((name): name is string => name !== undefined);
  assert.ok(packages.includes('ws') && packages.includes('@xterm/xterm'));
  let refused = 0;
  for (const from of ['/srv/pages/server/app.ts', '/srv/joint/src/main.ts']) {
    const load = createRequire(from);
    for (const name of packages) {
      try {
        assert.doesNotMatch(load.resolve(`${name}/package.json`), /^\/app\//u, `${name} from ${from}`);
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
        // A closed `exports` map still names the package it belongs to.
        assert.doesNotMatch((error as Error).message, /\/app\//u, `${name} from ${from}`);
        refused += 1;
      }
    }
  }
  assert.ok(refused > 0, 'some packages exist only in Remote');
  for (const { path, type, content } of joint.values()) {
    if (path.startsWith('/srv/') && type === 'link') assert.doesNotMatch(content!, /^\//u, `${path} stays in its own tree`);
  }
});

test('the pod runs as user 1000 on a read-only disk and serves Pages', async (t) => {
  const { Entrypoint, Cmd, User } = image('joint').Config;
  assert.deepEqual([Entrypoint, Cmd.at(-1), User], [['/usr/bin/node'], '/srv/joint/src/main.ts', image('remote').Config.User]);
  const status = readFileSync('/proc/1/status', 'utf8');
  assert.match(status, /^Uid:\t1000\t1000\t1000\t1000$/mu);
  assert.match(status, /^CapEff:\t0+$/mu);
  assert.match(status, /^NoNewPrivs:\t1$/mu);
  assert.match(readFileSync('/proc/1/mounts', 'utf8'), /^\S+ \/ \S+ ro[, ]/mu);
  assert.match(readFileSync('/proc/1/cmdline', 'utf8'), /\/srv\/joint\/src\/main\.ts/u);

  const health = (path: string) => fetch(`http://127.0.0.1:${ports.health}${path}`, { signal: AbortSignal.timeout(5_000) });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await health('/readyz').then(({ ok }) => ok, () => false)) break;
    await delay(500);
  }
  for (const path of ['/livez', '/startupz', '/readyz']) assert.equal((await health(path)).status, 200, path);
  assert.match(await (await health('/functions')).text(), /"serving"/u);
  await assert.rejects(fetch('http://127.0.0.1:8080/'), 'Remote is not enabled');

  const session = await startStack(t);
  assert.equal((await call('/readyz')).status, 200);
  for (const asset of ['/', '/shell.js', '/shell.css']) assert.equal((await call(asset)).status, 200, asset);
  await comment(session, await publish(session, 'smoke'), 'first comment');
});

test('Pages identifies its live source and advertises the live comment tools', async (t) => {
  const source = readFileSync('/srv/pages/LIVE_SOURCE', 'utf8');
  assert.match(source, /^[a-f0-9]{40}\n$/u);
  assert.equal(source, readFileSync('/repo/packages/pages/LIVE_SOURCE', 'utf8'));
  assert.equal(image('joint').Config.Labels['ca.sent-tech.pages.live-source'], source.trimEnd());

  const { startFakeIdp } = await import(fromPages.resolve('/srv/pages/tests/fixtures/v0/oidc.ts'));
  const { site } = await import(fromPages.resolve('/srv/pages/tests/fixtures/v0/server-http.ts'));
  const issuer = await startFakeIdp(t, site, ports.issuer);
  const path = '/api/v1/mcp/apps/pages';
  const token = await issuer.accessToken({ sub: 'owner', aud: site + path,
    scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
  const response = await call(path, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(response.status, 200, response.body);
  const tools = JSON.parse(response.body).result.tools as { name: string }[];
  for (const name of ['artifacts_comments_reply', 'artifacts_comments_close']) {
    assert.ok(tools.some((tool) => tool.name === name), name);
  }
});
