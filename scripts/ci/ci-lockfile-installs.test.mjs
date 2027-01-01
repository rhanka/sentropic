import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { violations, inspect } from './ci-lockfile-installs.mjs';
import { installTools } from './locked-tools.mjs';
import { addLock, candidateArchives, frozenRegistry, lockedVersions } from './frozen-registry.mjs';

test('should reject range resolution in CI, container, Make and script install paths', () => {
  for (const [file, source] of [
    ['Makefile', 'ci-tools:\n\tnpm install --prefix /tmp/tools typescript@5.4.5'],
    ['scripts/new.sh', 'npm i package@^1.0.0'],
    ['scripts/new.sh', 'npm x tool@^1'],
    ['scripts/new.sh', 'npm add tool@^1'],
    ['scripts/new.sh', 'npm --prefix /tmp/t install tool@^1'],
    ['scripts/new.sh', 'npm -s install tool@^1'],
    ['scripts/new.sh', 'npm --prefix /tmp/t -s install tool@^1'],
    ['scripts/tool.mjs', "execFileSync('npm', ['--prefix', '/tmp/t', 'install', 'tool@^1']);"],
    ['scripts/tool.mjs', "execFileSync('npm', ['-s', 'install', 'tool@^1']);"],
    ['Makefile', 'build:\n\t$(NPM) install tool@^1'],
    ['.github/workflows/new.yml', 'run: npx --yes tool@^1'],
    ['api/Dockerfile', 'RUN if test -f package-lock.json; then npm ci; else npm install; fi'],
    ['scripts/tool.mjs', "execFileSync('npm', ['install', 'tool@1.0.0']);"],
    ['scripts/tool.mjs', "execFileSync('npm',\n ['install', 'tool@1.0.0']);"],
    ['scripts/tool.sh', 'npm \\\n install tool@1.0.0'],
    ['packages/tool/package.json', '{"scripts":{"build":"npx tool@^1"}}'],
    ['scripts/tool.mjs', "execFileSync('npx', ['tool@^1']);"],
    ['.github/workflows/new.yml', 'run: make lock-root ENV=test-ci'],
  ]) assert.equal(violations(file, source).length, 1, file);
  assert.deepEqual(violations('Makefile', 'lock-root:\n\tnpm install --package-lock-only\nbuild:\n\tnpm ci'), ['Makefile:2: unlocked npm resolution']);
  assert.deepEqual(violations('scripts/test.sh', 'npm ci\nnpx --no-install vitest run'), []);
  assert.deepEqual(violations('api/Dockerfile', 'RUN rm /usr/local/bin/npx /root/.npm && ! command -v npx && test -e /app'), []);
});

test('should allow only the exact verbatim h2a port files their npm payload strings', () => {
  const portFile = 'packages/cluster-mesh/src/workstation/local/h2a/runtime/upgrade/index.ts';
  assert.deepEqual(violations(portFile, 'spawnSync("npm", ["i", "-g", "pkg@latest"])'), []);
  assert.deepEqual(violations(portFile, 'const s = `npm i -g @sentropic/h2a@1.0.0`'), []);
  // A different file with the same text is still refused.
  assert.equal(violations('packages/cluster-mesh/src/workstation/local/h2a/runtime/other.ts', 'spawnSync("npm", ["i", "-g", "pkg@latest"])').length, 1);
  // Only the npm-resolution check is waived: guarded authoring stays refused.
  assert.equal(violations(portFile, 'node scripts/ci/lock-authoring.mjs --write-locks').length, 1);
});

test('should allow stp to display its install command and still refuse to run one', () => {
  const source = 'packages/cluster-mesh/src/workstation/agent-terminal/peers.ts', spec = 'packages/cluster-mesh/tests/workstation/agent-terminal/program.spec.ts';
  const shown = "  const manager = path.split(/x/).includes('.pnpm') ? 'pnpm add' : 'npm install';", asserted = "expect(out).toContain('npm install one@1.2.3');";
  assert.deepEqual(violations(source, shown), []);
  assert.deepEqual(violations(spec, asserted), []);
  assert.equal(violations('packages/cluster-mesh/src/workstation/agent-terminal/other.ts', shown).length, 1);
  assert.equal(violations(source, asserted).length, 1);
  for (const call of ["execSync('npm install a@1')", "const cmd = 'npm install a@1';\nexecSync(cmd)", "exec(\n// a\n// b\n// c\n// d\n'npm install a@1')",
    "promisify(exec)('npm install a@1')", 'await execa`npm install a@1`', "runShell('npm install a@1')", "spawn('npm', ['install', 'a@1'])", "spawn('npx', ['a@1'])",
    "expect(execSync('npm install a@1')).toBe('')", "expect(out).toContain('npm install a@1'); execSync('npm install b@1')"]) {
    for (const file of [source, spec]) assert.equal(violations(file, call).length, 1, call);
  }
});

test('should install tool graphs with npm ci and refuse uncommitted profiles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-guard-'));
  try {
    const calls = [];
    installTools(['--prefix', dir, 'semver@7.7.2', '--ignore-scripts'], { run: (...args) => { calls.push(args); return { status: 0 }; } });
    assert.equal(calls[0][0], 'npm');
    assert.equal(calls[0][1][0], 'ci');
    assert.ok(calls[0][1].includes('--ignore-scripts'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'))).packages['node_modules/semver'].version, '7.7.2');
    assert.throws(() => installTools(['--prefix', dir, 'semver@999.0.0']), /No committed tool lock/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('should hide later registry publications and reject unknown packages', async () => {
  const versions = new Map();
  addLock(versions, { packages: { 'node_modules/locked-package': {
    version: '1.0.0', resolved: 'https://registry.npmjs.org/locked-package/-/locked-package-1.0.0.tgz', integrity: 'sha512-fixed',
    dependencies: { child: '^1.0.0' },
  } } });
  const registry = await frozenRegistry(versions);
  try {
    const metadata = await (await fetch(`${registry.url}/locked-package`)).json();
    assert.deepEqual(Object.keys(metadata.versions), ['1.0.0']);
    assert.equal(metadata.versions['1.0.0'].dist.integrity, 'sha512-fixed');
    assert.equal(metadata.versions['1.0.1'], undefined);
    assert.equal((await fetch(`${registry.url}/unknown`)).status, 404);
    assert.equal((await fetch(`${registry.url}/locked-package/-/locked-package-1.0.1.tgz`)).status, 404);
  } finally { await registry.close(); }
});

test('should have exact versions and integrity for every frozen registry artifact', () => {
  const root = new URL('../../', import.meta.url);
  for (const [name, entries] of lockedVersions(root.pathname)) for (const [version, entry] of entries) {
    assert.match(version, /^\d+\.\d+\.\d+(?:[-+].*)?$/, `${name} version`);
    assert.match(entry.dist.integrity, /^sha(?:1|256|384|512)-[A-Za-z0-9+/=]+$/, `${name}@${version} integrity`);
  }
});

test('should expose a prospective contracts lock only after publication or with candidate bytes', async () => {
  const root = new URL('../../', import.meta.url).pathname;
  const name = '@sentropic/contracts';
  const version = '0.3.5';
  const versions = lockedVersions(root);
  const locked = versions.get(name).get(version);
  assert.equal(locked.pendingPublication, true);
  const readPackument = registry => fetch(`${registry.url}/${encodeURIComponent(name)}`);
  const absent = { lookup: async () => ({ status: 'absent' }) };
  const published = { lookup: async () => ({ status: 'present', meta: { dist: locked.dist } }) };
  const mismatched = { lookup: async () => ({ status: 'present', meta: { dist: {} } }) };
  for (const [registry, latest] of [[absent, '0.3.4'], [published, version], [mismatched, null]]) {
    const frozen = await frozenRegistry(versions, [], { registry });
    try {
      const response = await readPackument(frozen);
      if (latest === null) {
        assert.equal(response.status, 502);
        assert.match(await response.text(), /differs from the frozen lock/);
      } else {
        const metadata = await response.json();
        assert.equal(metadata['dist-tags'].latest, latest);
        assert.equal(Object.hasOwn(metadata.versions, version), latest === version);
      }
    } finally { await frozen.close(); }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prospective-contracts-'));
  try {
    fs.mkdirSync(path.join(dir, 'package'));
    fs.writeFileSync(path.join(dir, 'package/package.json'), JSON.stringify({ name, version }));
    const archive = path.join(dir, 'contracts.tgz');
    execFileSync('tar', ['-czf', archive, '-C', dir, 'package']);
    const registry = { lookup: () => assert.fail('candidate should require no registry lookup') };
    const frozen = await frozenRegistry(versions, [archive], { registry });
    try {
      const metadata = await (await readPackument(frozen)).json();
      const candidate = metadata.versions[version];
      assert.ok(candidate.dist.tarball.startsWith(`${frozen.url}/__candidate/`));
      assert.deepEqual(Buffer.from(await (await fetch(candidate.dist.tarball)).arrayBuffer()), fs.readFileSync(archive));
    } finally { await frozen.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('should serve an optional peer exact pin absent from the workspace lock from the recorded universe', async () => {
  const root = new URL('../../', import.meta.url).pathname;
  const rootLock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  // The qualified optional peer @sentropic/engram@0.38.0 (recorded in the workspace lock) pins
  // @sentropic/mcp-platform exactly, while the workspace lock only links the 0.4.4 workspace.
  // It nests under the cluster-mesh workspace: the published cluster-mesh that
  // packages/remote installs still declares an older engram peer, so the root slot is refused.
  const engram = rootLock.packages['packages/cluster-mesh/node_modules/@sentropic/engram'];
  assert.equal(rootLock.packages['node_modules/@sentropic/engram'], undefined);
  assert.equal(engram.version, '0.38.0');
  assert.equal(engram.peerDependencies['@sentropic/mcp-platform'], '0.4.4');
  assert.equal(rootLock.packages['node_modules/@sentropic/mcp-platform']?.link, true, 'workspace lock only links the workspace version');
  assert.ok(!Object.entries(rootLock.packages).some(([loc, r]) => loc.includes('node_modules/') && loc.includes('mcp-platform') && r.version === '0.4.4'), 'no installed mcp-platform 0.4.4 anywhere in the workspace lock');
  const versions = lockedVersions(root);
  const pinned = versions.get('@sentropic/mcp-platform')?.get('0.4.4');
  assert.ok(pinned, 'the exact peer is recorded in the committed optional-peer pin lock');
  assert.equal(pinned.dist.tarball, 'https://registry.npmjs.org/@sentropic/mcp-platform/-/mcp-platform-0.4.4.tgz');
  assert.match(pinned.dist.integrity, /^sha512-[A-Za-z0-9+/=]+$/);
  const registry = await frozenRegistry(versions);
  try {
    const doc = await (await fetch(`${registry.url}/${encodeURIComponent('@sentropic/mcp-platform')}`)).json();
    assert.ok(doc.versions['0.4.4'], 'frozen packument serves the exact peer the optional peer requires');
    assert.equal(doc.versions['0.4.4'].dist.integrity, pinned.dist.integrity);
    assert.equal(doc.versions['0.4.4'].dependencies['@modelcontextprotocol/sdk'], '^1.31.0');
  } finally { await registry.close(); }
});

test('should resolve an optional peer whose own exact peer only the pin lock provides, and fail without it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-pin-'));
  const stage = path.join(dir, 'package');
  fs.mkdirSync(stage);
  const artifacts = new Map();
  const pack = (name, version, extra = {}) => {
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name, version, ...extra }));
    const archive = path.join(dir, `${name}-${version}.tgz`);
    execFileSync('tar', ['-czf', archive, '-C', dir, 'package']);
    artifacts.set(`${name}-${version}`, { archive, bytes: fs.readFileSync(archive) });
  };
  pack('pin-parent', '0.4.4');
  pack('pin-parent', '0.4.3');
  // Host depends on the ranged parent (like cluster-mesh -> mcp-platform); the optional peer
  // pins an exact version the workspace lock does not record, so only the pin lock can satisfy it.
  pack('pin-host', '1.0.0', { dependencies: { 'pin-parent': '>=0.4.0 <0.5.0' } });
  pack('pin-peer', '1.0.0', { peerDependencies: { 'pin-parent': '0.4.3' }, peerDependenciesMeta: { 'pin-parent': { optional: true } } });
  const upstream = http.createServer((req, res) => {
    if (req.url.endsWith('.tgz')) {
      const art = artifacts.get(req.url.slice(1, -4));
      if (!art) { res.writeHead(404); return res.end(); }
      return res.end(art.bytes);
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const entry = (name, version) => {
    const art = artifacts.get(`${name}-${version}`);
    return { name, version, dist: { tarball: `${upstreamUrl}/${name}-${version}.tgz`, integrity: `sha512-${createHash('sha512').update(art.bytes).digest('base64')}` } };
  };
  // Workspace lock records 0.4.4; the optional-peer pin lock adds the exact 0.4.3.
  const withPin = new Map([['pin-parent', new Map([['0.4.4', entry('pin-parent', '0.4.4')], ['0.4.3', entry('pin-parent', '0.4.3')]])]]);
  const withoutPin = new Map([['pin-parent', new Map([['0.4.4', entry('pin-parent', '0.4.4')]])]]);
  const peerArchive = artifacts.get('pin-peer-1.0.0').archive;
  const hostArchive = artifacts.get('pin-host-1.0.0').archive;
  // Core install first (host pulls the workspace-locked 0.4.4), then the optional peer carrying
  // its exact pin: the same two-phase shape as qualify-published-install's core + PEERS installs.
  const solve = async (versions, commands) => {
    const registry = await frozenRegistry(versions, [hostArchive, peerArchive]);
    try {
      const cwd = fs.mkdtempSync(path.join(dir, 'consumer-'));
      const cache = fs.mkdtempSync(path.join(dir, 'cache-'));
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ private: true }));
      let result;
      for (const args of commands) {
        result = await new Promise((resolve, reject) => {
          const child = spawn('npm', ['install', ...args, '--registry', registry.url, '--cache', cache,
            '--save-exact', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
          let output = '';
          child.stdout.on('data', (d) => { output += d; });
          child.stderr.on('data', (d) => { output += d; });
          child.once('error', reject);
          child.once('close', (code) => resolve({ code, output, cwd }));
        });
        if (result.code !== 0) return result;
      }
      return result;
    } finally { await registry.close(); }
  };
  try {
    const pinned = await solve(withPin, [[hostArchive], [peerArchive]]);
    assert.equal(pinned.code, 0, pinned.output);
    assert.equal(JSON.parse(fs.readFileSync(path.join(pinned.cwd, 'node_modules/pin-parent/package.json'))).version, '0.4.3',
      'the exact peer resolves from the recorded pin and satisfies the range, like a real consumer install');
    const missing = await solve(withoutPin, [[hostArchive], [peerArchive]]);
    assert.notEqual(missing.code, 0, `without the recorded pin the solve must fail:\n${missing.output}`);
    assert.match(missing.output, /No matching version found for pin-parent@0\.4\.3/, 'the ETARGET of the frozen universe gap');
  } finally {
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('should install real candidate tarballs and replay their lock after closing the registry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locked-candidate-'));
  try {
    const archives = path.join(dir, 'archives');
    fs.mkdirSync(archives);
    for (const name of ['locked-parent', 'locked-child']) {
      const stage = path.join(dir, name, 'package');
      fs.mkdirSync(stage, { recursive: true });
      fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name, version: '1.0.0',
        ...(name === 'locked-parent' ? { dependencies: { 'locked-child': '^1.0.0' } } : {}) }));
      execFileSync('tar', ['-czf', path.join(archives, `${name}.tgz`), '-C', path.dirname(stage), 'package']);
    }
    const cwd = path.join(dir, 'consumer');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, 'package.json'), '{"private":true}');
    execFileSync(process.execPath, [new URL('./locked-consumer.mjs', import.meta.url).pathname,
      path.join(archives, 'locked-parent.tgz'), path.join(archives, 'locked-child.tgz'), '--ignore-scripts'], { cwd, stdio: 'pipe' });
    const lock = JSON.parse(fs.readFileSync(path.join(cwd, 'package-lock.json')));
    assert.equal(path.resolve(cwd, lock.packages['node_modules/locked-child'].resolved.slice(5)), `${archives}/locked-child.tgz`);
    assert.equal(fs.lstatSync(path.join(cwd, 'node_modules/locked-parent')).isSymbolicLink(), false);
    execFileSync('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd, stdio: 'pipe' });
    assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'node_modules/locked-child/package.json'))).version, '1.0.0');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('should prevent unlocked installation paths in the declared scan trees and file types', () => {
  assert.deepEqual(inspect(new URL('../../', import.meta.url).pathname), []);
});

test('should admit only named candidates and manifest file specs, never stray siblings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-shadow-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    for (const name of ['primary', 'explicit', 'stray', 'src/stray']) fs.writeFileSync(path.join(dir, `${name}.tgz`), 'stray');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { explicit: 'file:explicit.tgz' } }));
    assert.deepEqual(candidateArchives(['primary.tgz'], dir).sort(), ['explicit.tgz', 'primary.tgz'].map(name => path.join(dir, name)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('should install the locked transitive version even when upstream publishes a newer match', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publication-race-'));
  const stage = path.join(dir, 'package');
  fs.mkdirSync(stage);
  const artifacts = new Map();
  for (const version of ['1.0.0', '1.0.1']) {
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'race-child', version }));
    const archive = path.join(dir, `${version}.tgz`);
    execFileSync('tar', ['-czf', archive, '-C', dir, 'package']);
    artifacts.set(version, fs.readFileSync(archive));
  }
  let metadataRequests = 0;
  const upstream = http.createServer((req, res) => {
    if (req.url.endsWith('.tgz')) { res.end(artifacts.get(req.url.slice(1, -4))); return; }
    metadataRequests += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: 'race-child', 'dist-tags': { latest: '1.0.1' }, versions: {
      '1.0.1': { name: 'race-child', version: '1.0.1', dist: { tarball: `${upstreamUrl}/1.0.1.tgz` } },
    } }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const registry = await frozenRegistry(new Map([['race-child', new Map([['1.0.0', {
    name: 'race-child', version: '1.0.0', dist: { tarball: `${upstreamUrl}/1.0.0.tgz`,
      integrity: `sha512-${createHash('sha512').update(artifacts.get('1.0.0')).digest('base64')}` },
  }]])]]));
  try {
    const cwd = path.join(dir, 'consumer');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, 'package.json'), '{"private":true,"dependencies":{"race-child":"^1.0.0"}}');
    const code = await new Promise((resolve, reject) => {
      const child = spawn('npm', ['install', '--registry', registry.url, '--cache', path.join(dir, 'cache'),
        '--ignore-scripts', '--no-audit', '--no-fund'], { cwd, stdio: 'ignore' });
      child.once('error', reject); child.once('close', resolve);
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'node_modules/race-child/package.json'))).version, '1.0.0');
    assert.equal(metadataRequests, 0, 'live registry metadata must never influence the install');
  } finally {
    await registry.close();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('should keep reviewed exemptions owned and unexpired', () => {
  const root = new URL('../../', import.meta.url);
  const policy = JSON.parse(fs.readFileSync(new URL('.security/ci-lockfile-policy.json', root)));
  for (const id of ['h2a-verbatim-port-npm-strings']) {
    const entry = policy[id];
    assert.ok(entry?.owner, `${id} owner`);
    assert.match(entry.review_by, /^\d{4}-\d{2}-\d{2}T00:00:00Z$/, `${id} UTC expiry`);
    assert.ok(Date.parse(entry.review_by) > Date.now(), `${id} review expired`);
    assert.ok(entry.scope && entry.removal_trigger, `${id} bounded scope and removal trigger`);
  }
  // catalog-sca closed under owner option A (every catalog profile is audited by
  // the SCA gate with a blocking vulnerable fixture); it must stay absent.
  // BRLOCK-EX1 was removed after PR 846 merged; it must stay absent from the policy.
  assert.equal(policy['catalog-sca'], undefined, 'catalog-sca removed under owner option A');
  assert.equal(policy['BRLOCK-EX1'], undefined, 'BRLOCK-EX1 removed after PR 846 merged');
  // candidate-archives was reclassified as a permanent structural boundary under
  // owner option C; it must stay absent from the policy.
  assert.equal(policy['candidate-archives'], undefined, 'candidate-archives reclassified as a permanent boundary');
  // shared-node-tag was removed once the shared image default was pinned by digest.
  assert.equal(policy['shared-node-tag'], undefined, 'shared-node-tag removed: the shared image is pinned');
  assert.match(fs.readFileSync(new URL('Makefile', root), 'utf8'), /^export LLM_MESH_NODE_IMAGE \?= \S+@sha256:[a-f0-9]{64}$/m);
  // maintenance-targets, l5-snapshot and lock-authoring were removed once all
  // authoring moved behind the single guarded command; they must stay absent.
  for (const id of ['maintenance-targets', 'l5-snapshot', 'lock-authoring']) {
    assert.equal(policy[id], undefined, `${id} removed: authoring moved behind the guarded command`);
  }
});

test('should digest-pin the lock guard runtime and mock container base', () => {
  const root = new URL('../../', import.meta.url);
  const make = fs.readFileSync(new URL('Makefile', root), 'utf8');
  const guardMake = fs.readFileSync(new URL('.security/ci-lockfile-installs.mk', root), 'utf8');
  assert.match(guardMake, /^CI_LOCKFILE_NODE_IMAGE := \S+@sha256:[a-f0-9]{64}$/m);
  assert.equal((guardMake.match(/\$\(CI_LOCKFILE_NODE_IMAGE\) node/g) ?? []).length, 2);
  assert.ok(!guardMake.includes('$(LLM_MESH_NODE_IMAGE)'));
  const dockerfile = fs.readFileSync(new URL('tools/scw-tem-mock/Dockerfile', root), 'utf8');
  assert.match(dockerfile, /^FROM \S+@sha256:[a-f0-9]{64}$/m);
});

test('should not concatenate digests onto the shared node tag', () => {
  const root = new URL('../../', import.meta.url);
  const pinned = /^(?:ghcr\.io\/rhanka\/base\/node-dev:26|node:24-bookworm-slim)@sha256:[0-9a-f]{64}$/;
  for (const file of ['Makefile', 'deploy/ci/artifact-content/tests.mk', 'deploy/ci/artifact-data-guard/targets.mk']) {
    const source = fs.readFileSync(new URL(file, root), 'utf8');
    assert.ok(!/\$\(LLM_MESH_NODE_IMAGE\)@sha256:[0-9a-f]{64}/.test(source), `${file}: shared-tag digest concatenation`);
  }
  const make = fs.readFileSync(new URL('Makefile', root), 'utf8');
  for (const name of ['IDP_SYNC_NODE_IMAGE', 'ARTIFACT_CONTENT_NODE_IMAGE', 'ARTIFACT_DATA_GUARD_NODE_IMAGE']) {
    assert.match(make, new RegExp(`^${name} := \\S+@sha256:[0-9a-f]{64}$`, 'm'), `${name} digest-pinned`);
    assert.ok(pinned.test(make.match(new RegExp(`^${name} := (\\S+)$`, 'm'))[1]), `${name} expected image`);
  }
});

test('should bind every scanned installer call to a committed profile or consumer closure', async () => {
  const { checkBindings } = await import('./install-bindings.mjs');
  const root = new URL('../../', import.meta.url).pathname;
  const tools = JSON.parse(fs.readFileSync(path.join(root, 'scripts/ci/tool-locks.json')));
  const consumers = JSON.parse(fs.readFileSync(path.join(root, 'scripts/ci/consumer-locks.json')));
  assert.deepEqual(checkBindings(root, tools, consumers), []);
  const missingTool = structuredClone(tools);
  delete missingTool['semver@7.7.2'];
  assert.ok(checkBindings(root, missingTool, consumers).some(s => s.includes('semver@7.7.2')));
  const missingClosure = structuredClone(consumers);
  delete missingClosure['@sentropic/llm-mesh@0.19.2'];
  assert.ok(checkBindings(root, tools, missingClosure).some(s => s.includes('@sentropic/llm-mesh@0.19.2')));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binding-typo-'));
  try {
    fs.writeFileSync(path.join(dir, 'Makefile'), 'build:\n\tnode /workspace/scripts/ci/locked-tools.mjs --prefix /tmp/t semver@999.0.0\n\tnode /workspace/scripts/ci/locked-consumer.mjs @sentropic/llm-mesh@999.0.0');
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts/new.mjs'), "execFileSync(process.execPath, ['/workspace/scripts/ci/locked-tools.mjs', '--prefix', '/tmp/t', 'semver@999.0.1']);");
    const errors = checkBindings(dir, tools, consumers);
    assert.ok(errors.some(s => s.includes('semver@999.0.0')));
    assert.ok(errors.some(s => s.includes('@sentropic/llm-mesh@999.0.0')));
    assert.ok(errors.some(s => s.includes('semver@999.0.1')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('should author all locks through the single guarded command without policy exceptions', async () => {
  const root = new URL('../../', import.meta.url);
  const policy = JSON.parse(fs.readFileSync(new URL('.security/ci-lockfile-policy.json', root)));
  for (const id of ['maintenance-targets', 'l5-snapshot', 'lock-authoring']) {
    assert.equal(policy[id], undefined, `${id} removed: authoring moved behind the guarded command`);
  }
  const guard = fs.readFileSync(new URL('./ci-lockfile-installs.mjs', import.meta.url), 'utf8');
  assert.ok(!guard.includes('maintenanceTargets'), 'no Makefile maintenance-target skip remains');
  assert.ok(!guard.includes('snapshotStart'), 'no L5 snapshot line-range skip remains');
  assert.ok(guard.includes('scripts/ci/lock-authoring.mjs'), 'single guarded authoring boundary is exempted');
  for (const [file, source] of [
    ['Makefile', 'lock-root:\n\tnpm install --package-lock-only'],
    ['Makefile', 'install-ui:\n\tnpm install ${NPM_LIB}'],
    ['tools/memory-mcp-l5/pack.mjs', "execFileSync('npm', ['install', '--prefix', tmp]);"],
  ]) assert.equal(violations(file, source).length, 1, `${file} raw authoring stays forbidden`);
});

test('should confine guarded authoring invocations to maintenance entrypoints', () => {
  assert.deepEqual(violations('scripts/ci/lock-authoring.mjs', 'node scripts/ci/lock-authoring.mjs --write-locks lock --prefix /tmp/x'), []);
  assert.deepEqual(violations('scripts/ci/update-tool-locks.mjs', "import { renewCatalogs } from './lock-authoring.mjs';"), []);
  assert.deepEqual(violations('tools/memory-mcp-l5/pack.mjs', "import { snapshotToolchain } from '../../scripts/ci/lock-authoring.mjs';"), []);
  assert.deepEqual(violations('.security/ci-lockfile-installs.mk', 'node scripts/ci/update-tool-locks.mjs --write-locks'), []);
  assert.deepEqual(violations('Makefile', 'install-ui:\n\tnode /workspace/scripts/ci/lock-authoring.mjs --write-locks add --prefix /workspace --workspace ui -- lodash@4.17.21'), []);
  assert.deepEqual(violations('Makefile', 'memory-l5-toolchain-snapshot:\n\tnode tools/memory-mcp-l5/pack.mjs --snapshot-toolchain --write-locks --root /workspace'), []);
  assert.deepEqual(violations('packages/remote/Makefile', 'lock-remote: check-remote-env\n\tnode /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/packages/remote --no-workspaces'), []);
  for (const [file, source] of [
    ['.github/workflows/new.yml', 'run: node scripts/ci/lock-authoring.mjs --write-locks lock --prefix /tmp/x'],
    ['.github/workflows/new.yml', 'run: make chat-migration-lockfiles ENV=test-ci'],
    ['api/Dockerfile', 'RUN node scripts/ci/lock-authoring.mjs --write-locks add left-pad@1.3.0'],
    ['scripts/runtime.mjs', "spawn('node', ['scripts/ci/lock-authoring.mjs', '--write-locks']);"],
    ['scripts/other.mjs', 'node scripts/ci/update-tool-locks.mjs --write-locks'],
    ['scripts/other.mjs', 'node tools/memory-mcp-l5/pack.mjs --snapshot-toolchain --root /workspace'],
    ['Makefile', 'build:\n\tnode /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace'],
    ['packages/remote/Makefile', 'test-remote:\n\tnode /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/packages/remote'],
    ['packages/remote/Makefile', 'lock-remote:\n\tnpm install --package-lock-only'],
    ['packages/other/Makefile', 'lock-remote:\n\tnode /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/packages/other'],
    ['.github/workflows/new.yml', 'run: make -f packages/remote/Makefile lock-remote ENV=test-ci'],
  ]) assert.equal(violations(file, source).length, 1, `${file} unauthorized authoring is rejected`);
});

test('should refuse CI on the host and forward CI into authoring containers', () => {
  const root = new URL('../../', import.meta.url);
  const make = fs.readFileSync(new URL('Makefile', root), 'utf8');
  const block = (target) => {
    const lines = make.split('\n');
    const start = lines.findIndex((line) => new RegExp(`^${target}:`).test(line));
    assert.notEqual(start, -1, `${target} exists`);
    const recipe = [];
    for (let i = start + 1; i < lines.length && lines[i].startsWith('\t'); i++) recipe.push(lines[i]);
    return recipe.join('\n');
  };
  for (const target of ['install-ui', 'install-ui-dev', 'install-api', 'install-api-dev', 'lock-api', 'lock-root', 'lock-e2e', 'chat-migration-lockfiles', 'lock-idp-web', 'lock-pages', 'memory-l5-toolchain-snapshot']) {
    const recipe = block(target);
    assert.ok(recipe.includes('test -z'), `${target} refuses CI on the host`);
    assert.ok(recipe.includes('-e CI'), `${target} forwards CI into the container`);
  }
});

test('should install workspace members through the root lockfile, never a member prefix', async () => {
  const authoring = await import('./lock-authoring.mjs');
  const calls = [];
  const run = (args) => { calls.push(args); return { status: 0 }; };
  authoring.addDependency({ prefix: '/workspace', workspace: 'ui', specs: ['left-pad@1.3.0'] }, { run, env: {}, writeLocks: true });
  assert.deepEqual(calls[0].slice(0, 5), ['install', '--prefix', '/workspace', '--workspace', 'ui']);
  assert.ok(calls[0].includes('left-pad@1.3.0'));
  assert.ok(!calls[0].some((arg) => arg === '/workspace/ui'), 'no member-dir prefix');
  const root = new URL('../../', import.meta.url);
  const make = fs.readFileSync(new URL('Makefile', root), 'utf8');
  assert.match(make, /--prefix \/workspace --workspace ui/);
  assert.match(make, /--prefix \/workspace --workspace api/);
});

test('should parse the authoring CLI without leaking flag values into specs', async () => {
  const { parseAuthoringArgv } = await import('./lock-authoring.mjs');
  for (const argv of [
    ['--write-locks', 'add', '--prefix', '/workspace', '--workspace', 'ui', '--', 'lodash@4.17.21'],
    ['--write-locks', 'add', '--prefix', '/workspace', '--workspace', 'ui', 'lodash@4.17.21'],
  ]) {
    const parsed = parseAuthoringArgv(argv);
    assert.equal(parsed.command, 'add');
    assert.equal(parsed.prefix, '/workspace');
    assert.equal(parsed.workspace, 'ui');
    assert.deepEqual(parsed.specs, ['lodash@4.17.21']);
  }
  assert.throws(() => parseAuthoringArgv(['--write-locks', 'add', '--prefix', '--', 'lodash@4.17.21']), /prefix/);
  assert.throws(() => parseAuthoringArgv(['--write-locks', 'add', '--prefix', '/workspace', 'lodash@4.17.21', '--bogus']), /bogus/);
  assert.throws(() => parseAuthoringArgv(['--write-locks', 'lock', '--bogus']), /bogus/);
  const lockParsed = parseAuthoringArgv(['--write-locks', 'lock', '--prefix', '/workspace', '--workspaces-root']);
  assert.equal(lockParsed.command, 'lock');
  assert.equal(lockParsed.workspacesRoot, true);
  const snapshotParsed = parseAuthoringArgv(['--write-locks', 'snapshot-toolchain', '--root', '/workspace']);
  assert.equal(snapshotParsed.command, 'snapshot-toolchain');
  assert.equal(snapshotParsed.root, '/workspace');
  assert.equal(parseAuthoringArgv(['--write-locks', 'renew-catalog']).command, 'renew-catalog');
  assert.throws(() => parseAuthoringArgv(['--write-locks']), /unknown command/);
});

test('should guard the toolchain snapshot with CI refusal, --write-locks and --ignore-scripts', async () => {
  const authoring = await import('./lock-authoring.mjs');
  const root = new URL('../../', import.meta.url);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-guard-'));
  try {
    fs.writeFileSync(path.join(work, 'Makefile'), fs.readFileSync(new URL('Makefile', root)));
    const calls = [];
    const run = (args) => {
      calls.push(args);
      const tmp = args[args.indexOf('--prefix') + 1];
      if (args[0] === 'install') {
        const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'));
        const packages = {};
        for (const [name, version] of Object.entries(pkg.dependencies)) packages[`node_modules/${name}`] = { version };
        fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify({ packages }));
      }
      if (args[0] === 'install' || args[0] === 'ci') {
        fs.mkdirSync(path.join(tmp, 'node_modules', '.bin'), { recursive: true });
        for (const bin of ['tsc', 'api-extractor']) fs.writeFileSync(path.join(tmp, 'node_modules', '.bin', bin), '');
      }
      return { status: 0 };
    };
    assert.throws(() => authoring.snapshotToolchain(work, { run, env: { CI: 'true' }, writeLocks: true }), /forbidden in CI/);
    assert.throws(() => authoring.snapshotToolchain(work, { run, env: {}, writeLocks: false }), /--write-locks/);
    assert.equal(fs.existsSync(path.join(work, 'tools', 'memory-mcp-l5', 'artifacts', 'toolchain', 'toolchain.package-lock.json')), false, 'refused runs write nothing');
    calls.length = 0;
    authoring.snapshotToolchain(work, { run, env: {}, writeLocks: true });
    assert.equal(calls[0][0], 'install');
    assert.ok(calls[0].includes('--ignore-scripts'), 'resolve ignores scripts');
    assert.equal(calls[1][0], 'ci');
    assert.ok(calls[1].includes('--ignore-scripts'), 'replay ignores scripts');
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});

test('should guard catalog renewal with CI refusal and explicit --write-locks', async () => {
  const authoring = await import('./lock-authoring.mjs');
  const run = (args) => args;
  assert.throws(() => authoring.renewCatalogs({ run, env: { CI: 'true' }, writeLocks: true }), /forbidden in CI/);
  assert.throws(() => authoring.renewCatalogs({ run, env: {}, writeLocks: false }), /--write-locks/);
});

test('should renew catalogs with lock-only, script-safe and offline flags', async () => {
  const authoring = await import('./lock-authoring.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-flags-'));
  try {
    for (const name of ['tool-locks.json', 'consumer-locks.json']) {
      fs.writeFileSync(path.join(dir, name), JSON.stringify({ 'probe@1.0.0': { manifest: { name: 'probe', version: '1.0.0' } } }));
    }
    const calls = [];
    const run = (args) => {
      calls.push(args);
      fs.writeFileSync(path.join(args[args.indexOf('--prefix') + 1], 'package-lock.json'), '{}');
      return { status: 0 };
    };
    authoring.renewCatalogs({ run, env: {}, writeLocks: true, catalogDir: dir });
    const installs = calls.filter((args) => args[0] === 'install');
    assert.ok(installs.length >= 2, 'each catalog profile resolves');
    for (const args of installs) {
      for (const flag of ['--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']) {
        assert.ok(args.includes(flag), `catalog renewal passes ${flag}`);
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('should select catalog renewal profiles with repeatable --profile flags', async () => {
  const { parseProfileArgs, selectProfiles } = await import('./lock-authoring.mjs');
  const entries = [
    { catalog: 'tool-locks.json', key: 'npm@11.16.0' },
    { catalog: 'tool-locks.json', key: '@types/node hono@4.10.7 typescript@5.4.5' },
    { catalog: 'consumer-locks.json', key: '@sentropic/auth-hono@0.15.0' },
  ];
  assert.deepEqual(parseProfileArgs(['--write-locks', '--profile', 'hono@4.10.7', '--profile=sdk@1.32.1']),
    ['hono@4.10.7', 'sdk@1.32.1']);
  assert.deepEqual(parseProfileArgs(['--write-locks']), []);
  assert.deepEqual(selectProfiles(entries, []).map((e) => e.key),
    ['npm@11.16.0', '@types/node hono@4.10.7 typescript@5.4.5', '@sentropic/auth-hono@0.15.0']);
  assert.deepEqual(selectProfiles(entries, ['npm@11.16.0']).map((e) => e.key), ['npm@11.16.0']);
  assert.deepEqual(selectProfiles(entries, ['hono@4.10.7']).map((e) => e.key),
    ['@types/node hono@4.10.7 typescript@5.4.5']);
  assert.deepEqual(selectProfiles(entries, ['consumer-locks.json:@sentropic/auth-hono@0.15.0']).map((e) => e.key),
    ['@sentropic/auth-hono@0.15.0']);
  assert.deepEqual(selectProfiles(entries, ['hono@4.10.7', '@types/node hono@4.10.7 typescript@5.4.5']).map((e) => e.key),
    ['@types/node hono@4.10.7 typescript@5.4.5']);
  assert.throws(() => selectProfiles(entries, ['vitest@9.9.9']), /No committed tool profile/);
});

test('should parse repeatable --profile flags on renew-catalog', async () => {
  const { parseAuthoringArgv } = await import('./lock-authoring.mjs');
  const parsed = parseAuthoringArgv(['--write-locks', 'renew-catalog', '--profile', 'hono@4.10.7', '--profile=sdk@1.32.1']);
  assert.deepEqual(parsed.profiles, ['hono@4.10.7', 'sdk@1.32.1']);
  assert.equal(parseAuthoringArgv(['--write-locks', 'renew-catalog']).profiles.length, 0);
});

test('should renew only selected profiles and rewrite only touched catalogs', async () => {
  const { renewCatalogs } = await import('./lock-authoring.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-profiles-'));
  try {
    const write = (name, doc) => fs.writeFileSync(path.join(dir, name), JSON.stringify(doc));
    write('tool-locks.json', { 'a@1.0.0': { manifest: { dependencies: { a: '1.0.0' } }, lock: {} } });
    write('consumer-locks.json', { 'b@2.0.0': { manifest: { dependencies: { b: '2.0.0' } }, lock: {} } });
    const calls = [];
    renewCatalogs({
      writeLocks: true,
      catalogDir: dir,
      profiles: ['a@1.0.0'],
      env: {},
      run: (args) => {
        calls.push(args);
        const prefix = args[args.indexOf('--prefix') + 1];
        fs.writeFileSync(path.join(prefix, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
        return { status: 0 };
      },
    });
    assert.equal(calls.length, 1);
    const toolDoc = JSON.parse(fs.readFileSync(path.join(dir, 'tool-locks.json')));
    assert.deepEqual(toolDoc['a@1.0.0'].lock, { lockfileVersion: 3, packages: {} });
    const consumerText = fs.readFileSync(path.join(dir, 'consumer-locks.json'), 'utf8');
    assert.equal(consumerText, JSON.stringify({ 'b@2.0.0': { manifest: { dependencies: { b: '2.0.0' } }, lock: {} } }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('should refuse CI and require explicit --write-locks in the guarded authoring command', async () => {
  const authoring = await import('./lock-authoring.mjs');
  const calls = [];
  const run = (args) => { calls.push(args); return { status: 0 }; };
  assert.throws(() => authoring.lockPackage({ prefix: '/tmp/p' }, { run, env: { CI: 'true' } }), /forbidden in CI/);
  assert.throws(() => authoring.lockPackage({ prefix: '/tmp/p' }, { run, env: {}, writeLocks: false }), /--write-locks/);
  calls.length = 0;
  authoring.lockPackage({ prefix: '/tmp/p' }, { run, env: {}, writeLocks: true });
  assert.deepEqual(calls[0].slice(0, 3), ['install', '--prefix', '/tmp/p']);
  assert.ok(calls[0].includes('--package-lock-only'), 'lock is package-lock-only');
  assert.ok(calls[0].includes('--ignore-scripts'), 'lock ignores scripts');
  assert.throws(() => authoring.addDependency({ prefix: '/tmp/p', specs: [] }, { run, env: {}, writeLocks: true }), /spec/);
  calls.length = 0;
  authoring.addDependency({ prefix: '/tmp/p', specs: ['left-pad@1.3.0'] }, { run, env: {}, writeLocks: true });
  assert.ok(calls[0].includes('left-pad@1.3.0'));
  assert.ok(!calls[0].includes('--package-lock-only'), 'dependency install writes node_modules too');
});
test('should pin a direct esbuild in every vite 8 tool profile for the DOM lane', () => {
  const root = new URL('../../', import.meta.url);
  const tools = JSON.parse(fs.readFileSync(new URL('scripts/ci/tool-locks.json', root)));
  const vite8 = Object.entries(tools).filter(([, profile]) => /^8\./.test(profile.manifest?.dependencies?.vite ?? ''));
  assert.equal(vite8.length, 3, 'exactly three vite 8 DOM profiles (BR01-EX4: two ^0.34.0 plus the 0.56.0 pane graph)');
  const pins = new Set();
  const vitePins = new Set();
  for (const [key, profile] of vite8) {
    vitePins.add(profile.manifest.dependencies.vite);
    const pinned = profile.manifest?.dependencies?.esbuild;
    assert.ok(pinned && /^\d+\.\d+\.\d+$/.test(pinned), `${key}: direct esbuild pin`);
    pins.add(pinned);
    assert.equal(profile.lock?.packages?.['node_modules/esbuild']?.version, pinned,
      `${key}: top-level esbuild lock matches the pin`);
  }
  assert.equal(pins.size, 1, 'single esbuild pin across vite 8 profiles');
  assert.equal(vitePins.size, 1, 'single vite 8 pin across the vite 8 DOM profiles');
});

test('should restrict locked-consumer to bound candidate and probe calls', async () => {
  const { checkConsumerBoundary } = await import('./install-bindings.mjs');
  const shell = (args) => `node scripts/ci/locked-consumer.mjs ${args} >/dev/null`;
  assert.deepEqual(checkConsumerBoundary(null, [['Makefile', shell('/pack/a.tgz --no-save --no-audit')]]), []);
  assert.deepEqual(checkConsumerBoundary(null, [['Makefile', shell('--no-save --no-audit @sentropic/llm-mesh@0.19.2')]]).length, 1);
  assert.deepEqual(checkConsumerBoundary(null, [['packages/cluster-mesh/tests/packaging/prepare.sh', shell('--no-save plain@1.0.0')]]), []);
  assert.deepEqual(checkConsumerBoundary(null, [['tools/gateway-evolution/packed-test.sh', shell('--no-audit --no-fund')]]), []);
  const js = (args) => `execFileSync(process.execPath, ['scripts/ci/locked-consumer.mjs', ${args}]);`;
  assert.deepEqual(checkConsumerBoundary(null, [['probe.mjs', js(`'--strict-peer-deps', 'plain@1.0.0'`)]]), []);
  assert.deepEqual(checkConsumerBoundary(null, [['probe.mjs', js(`'plain@1.0.0'`)]]).length, 1);
});

test('should see every live JS call shape and quoted markers', async () => {
  const { checkConsumerBoundary } = await import('./install-bindings.mjs');
  const seen = (source) => checkConsumerBoundary(null, [['probe.mjs', source]]);
  // Finding 2: the five live JS shapes, each carrying a plain-version probe,
  // must be seen (exactly one boundary error) instead of passing silently.
  assert.equal(seen(`execFileSync(process.execPath, ['scripts/ci/locked-consumer.mjs', 'plain@1.0.0'], { cwd: consumer });`).length, 1, 'execFileSync plus options');
  assert.equal(seen(`spawnSync(process.execPath, ['scripts/ci/locked-consumer.mjs', 'plain@1.0.0'], { cwd: consumer });`).length, 1, 'spawnSync plus options');
  assert.equal(seen(`run('node', ['scripts/ci/locked-consumer.mjs', 'plain@1.0.0']);`).length, 1, 'run node array');
  assert.equal(seen(`for (const [command, args] of [[process.execPath, ['scripts/ci/locked-consumer.mjs', 'plain@1.0.0']]]) {}`).length, 1, 'data tuple dispatch');
  assert.equal(seen(`run(process.execPath, [join(sourceRoot, 'scripts/ci/locked-consumer.mjs'), 'plain@1.0.0'], dir);`).length, 1, 'join path plus dir');
  // The same five shapes with genuine probe markers stay allowed.
  assert.deepEqual(seen(`execFileSync(process.execPath, ['scripts/ci/locked-consumer.mjs', '/pack/a.tgz'], { cwd: consumer });`), []);
  assert.deepEqual(seen(`spawnSync(process.execPath, ['scripts/ci/locked-consumer.mjs', '--strict-peer-deps', 'plain@1.0.0'], { cwd: consumer });`), []);
  assert.deepEqual(seen(`run('node', ['scripts/ci/locked-consumer.mjs', '/input/a.tgz']);`), []);
  assert.deepEqual(seen(`for (const [command, args] of [[process.execPath, ['scripts/ci/locked-consumer.mjs', '--strict-peer-deps']]]) {}`), []);
  assert.deepEqual(seen(`run(process.execPath, [join(sourceRoot, 'scripts/ci/locked-consumer.mjs'), tarball], dir);`), []);
  // Finding 3: quoted JS markers count as token boundaries; bare words in
  // paths or package names do not count as dynamic admissions.
  assert.deepEqual(seen(`execFileSync(process.execPath, ['scripts/ci/locked-consumer.mjs', '-g', 'plain@1.0.0']);`), [], 'quoted -g');
  assert.deepEqual(seen(`execFileSync(process.execPath, ['scripts/ci/locked-consumer.mjs', '--save-dev', 'plain@1.0.0']);`), [], 'quoted --save-dev');
  assert.equal(seen(`node scripts/ci/locked-consumer.mjs --prefix /tmp/candidate-x plain@1.0.0`).length, 1, 'candidate-word path');
  assert.equal(seen(`node scripts/ci/locked-consumer.mjs --no-save --no-audit plain@1.0.0`).length, 1, '--no-save stays rejected');
});

test('should install the candidate-free llm0192 consumer from its committed lock', () => {
  const root = new URL('../../', import.meta.url);
  const mk = fs.readFileSync(new URL('packages/cluster-mesh/tests/packaging/llm0192.mk', root), 'utf8');
  assert.ok(!mk.includes('locked-consumer.mjs'), 'llm0192 uses npm ci, not the frozen registry');
  assert.ok(mk.includes('npm ci'), 'llm0192 installs from its committed consumer lock');
  assert.ok(mk.includes('@sentropic/llm-mesh@0.19.2'), 'llm0192 still qualifies mesh 0.19.2');
});

test('should keep every locked-consumer call inside the permanent probe boundary', async () => {
  const { checkConsumerBoundary } = await import('./install-bindings.mjs');
  const root = new URL('../../', import.meta.url).pathname;
  assert.deepEqual(checkConsumerBoundary(root), []);
});

test('should serve cluster-mesh runtime @sentropic/contracts from the mounted frozen registry universe', () => {
  // LOCKED_INSTALL_MOUNTS mounts only scripts/ci and root package-lock.json; selected/package-lock.json
  // is not mounted during qualify-published-install, so @sentropic/contracts must live in consumer-locks.json.
  const root = new URL('../../', import.meta.url).pathname;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'mounted-frozen-'));
  try {
    fs.mkdirSync(path.join(stage, 'scripts/ci'), { recursive: true });
    for (const file of ['tool-locks.json', 'consumer-locks.json', 'optional-peer-pins.json']) {
      fs.copyFileSync(path.join(root, 'scripts/ci', file), path.join(stage, 'scripts/ci', file));
    }
    fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(stage, 'package-lock.json'));
    const versions = lockedVersions(stage);
    const mesh = JSON.parse(fs.readFileSync(path.join(root, 'packages/cluster-mesh/package.json'), 'utf8'));
    const contracts = JSON.parse(fs.readFileSync(path.join(root, 'packages/contracts/package.json'), 'utf8'));
    assert.ok(versions.get('@sentropic/contracts')?.has(contracts.version),
      `mounted frozen registry universe lacks @sentropic/contracts@${contracts.version} (required by ${mesh.dependencies['@sentropic/contracts']})`);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
});
