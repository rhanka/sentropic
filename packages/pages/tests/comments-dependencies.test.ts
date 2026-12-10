import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const COMMENTS_DIR = new URL('../server/comments/', import.meta.url);

interface Installed { version: string; dependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> }
interface LockEntry { peer?: boolean; optional?: boolean }

function satisfiesCaret(range: string, version: string): boolean {
  const base = range.replace(/^\^/, '').split('.').map(Number);
  const parts = version.split('.').map(Number);
  if (parts[0] !== base[0]) return false;
  for (let i = 1; i < 3; i += 1) {
    if (parts[i] !== base[i]) return (parts[i] ?? 0) > (base[i] ?? 0);
  }
  return true;
}

test('clean nested install resolves the three runtime imports, with H2 peer shape', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pages-comments-'));
  try {
    cpSync(new URL('package.json', COMMENTS_DIR), join(dir, 'package.json'));
    cpSync(new URL('package-lock.json', COMMENTS_DIR), join(dir, 'package-lock.json'));
    execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: dir, stdio: 'pipe', env: { ...process.env, npm_config_cache: join(dir, 'cache') },
    });
    const probe = join(dir, 'probe.mjs');
    cpSync(new URL('./fixtures/comments-resolve-probe.mjs', import.meta.url), probe);
    const { resolveFromHere } = (await import(pathToFileURL(probe).href)) as { resolveFromHere: (s: string) => string };
    assert.ok(resolveFromHere('@sentropic/cluster-mesh/comments').startsWith('file://'));
    assert.ok(resolveFromHere('@sentropic/comments').startsWith('file://'));
    assert.ok(resolveFromHere('pg').startsWith('file://'));
    const installed = (name: string): Installed =>
      JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8'));
    assert.equal(installed('@sentropic/cluster-mesh').version, '0.30.0');
    assert.equal(installed('@sentropic/comments').version, '0.4.0');
    assert.equal(installed('pg').version, '8.23.1');
    assert.ok(!existsSync(join(dir, 'node_modules/@sentropic/design-system-svelte')));
    assert.ok(!existsSync(join(dir, 'node_modules/@sentropic/cluster-mesh/node_modules/jose')));
    assert.equal(installed('@sentropic/cluster-mesh').peerDependenciesMeta?.jose?.optional, true);
    const sdkJose = installed('@modelcontextprotocol/sdk').dependencies?.jose;
    const nestedJose = join(dir, 'node_modules/@modelcontextprotocol/sdk/node_modules/jose/package.json');
    assert.ok(sdkJose && satisfiesCaret(sdkJose, (JSON.parse(readFileSync(nestedJose, 'utf8')) as Installed).version));
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')) as { packages: Record<string, LockEntry> };
    assert.ok(!Object.keys(lock.packages).some((k) => k.includes('design-system')));
    // 0.30.0 keeps the optional jose peer but the reified tree drops its record.
    assert.equal(lock.packages['node_modules/jose'], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nested install is wired into build and image', () => {
  assert.match(readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'), /server\/comments/);
  assert.match(readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'), /npm ci/);
  assert.match(readFileSync(new URL('../Makefile', import.meta.url), 'utf8'), /install-pages-comments/);
  assert.match(readFileSync(new URL('../../../Makefile', import.meta.url), 'utf8'), /server\/comments/);
});
