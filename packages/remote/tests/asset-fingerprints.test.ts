import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

// Keep mutated inputs and repeated builds isolated from the other UI suites.
function fixture(t: TestContext) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const scratch = mkdtempSync(join(root, '.asset-build-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const dir = join(scratch, 'remote');
  mkdirSync(dir);
  for (const path of ['site-header/src', 'cluster-mesh/ui', 'llm-mesh/src/speech']) cpSync(join(root, '..', path), join(scratch, path), { recursive: true });
  for (const path of ['build.mjs', 'package.json', 'src']) cpSync(join(root, path), join(dir, path), { recursive: true });
  const build = () => execFileSync(process.execPath, ['build.mjs'], { cwd: dir, stdio: 'pipe' });
  return { dir, build };
}

test('should fingerprint every asset in the shell and both passkey pages with its served bytes', async (t) => {
  const { dir, build } = fixture(t);
  build();
  const { liveRuntime } = await import('./fixtures/live/runtime.ts');
  const { request } = await liveRuntime(t, { REMOTE_UI_DIST_DIR: join(dir, 'dist/ui') });
  for (const [path, count] of [['/', 9], ['/auth/step-up/blank', 4], ['/auth/step-up/done', 4]] as const) {
    const page = await request(path);
    assert.equal(page.status, 200, path);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const refs = (await page.text()).match(/\/assets\/[^"'\s<>]*/gu) ?? [];
    assert.equal(refs.length, count, path);
    assert.equal(refs.some(ref => ref.startsWith('/assets/pane.css?v=')), path === '/');
    assert.equal(refs.some(ref => ref.startsWith('/assets/manifest.webmanifest?v=')), path === '/');
    assert.equal(refs.some(ref => ref.startsWith('/assets/apple-touch-icon.png?v=')), path === '/');
    for (const ref of refs) {
      assert.match(ref, /^\/assets\/[\w.-]+\?v=[a-f0-9]{16}$/u, path);
      const asset = await request(ref);
      assert.equal(asset.status, 200, ref);
      assert.equal(asset.headers.get('cache-control'), 'public, max-age=300');
      const hash = createHash('sha256').update(new Uint8Array(await asset.arrayBuffer())).digest('hex');
      assert.equal(ref.split('?v=')[1], hash.slice(0, 16), ref);
    }
  }
});

test('should change only the affected asset URL when a bundle input changes', (t) => {
  const { dir, build } = fixture(t);
  const urls = () => readFileSync(join(dir, 'dist/ui/index.html'), 'utf8').match(/\/assets\/[^"]+/gu)!;
  build();
  const before = urls();
  const css = readFileSync(join(dir, 'dist/ui/assets/pane.css'), 'utf8');
  assert.match(css, /\.st-appHeader\b/u);
  assert.match(css, /\.st-panelSection__disclosure\b/u);
  assert.match(css, /\.st-icon\b/u);
  appendFileSync(join(dir, 'src/ui/shell/app.ts'), '\nconsole.info("second build");\n');
  build();
  const changed = urls().filter(url => !before.includes(url));
  assert.equal(changed.length, 1);
  assert.match(changed[0], /^\/assets\/app\.js\?v=/u);
});

test('should reject an asset left in dist but not written by this build', (t) => {
  const { dir, build } = fixture(t);
  mkdirSync(join(dir, 'dist/ui/assets'), { recursive: true });
  writeFileSync(join(dir, 'dist/ui/assets/stale.js'), 'export {};');
  appendFileSync(join(dir, 'src/ui/step-up/done.html'), '<script src="/assets/stale.js"></script>');
  assert.throws(build, /\/assets\/stale\.js/u);
});

test('should compile a typed snippet left in a pane with a JavaScript script after packaging', t => {
  const { dir, build } = fixture(t);
  const candidate = dirname(findPackageJSON('@sentropic/chat-ui', import.meta.url)!);
  const local = join(dir, 'node_modules/@sentropic/chat-ui');
  cpSync(candidate, local, { recursive: true });
  // svelte-package strips the script language but leaves types on snippet parameters.
  appendFileSync(join(local, 'dist/pane/PortfolioPane.svelte'), `
    {#snippet packedLabel(label: string)}<span>{label}</span>{/snippet}
    {@render packedLabel('typed-pane-label')}
  `);
  build();
  assert.match(readFileSync(join(dir, 'dist/ui/assets/app.js'), 'utf8'), /typed-pane-label/);
});

test('should reject a pane version different from the checked archive', t => {
  const { dir, build } = fixture(t);
  const manifest = join(dir, 'package.json');
  const local = JSON.parse(readFileSync(manifest, 'utf8'));
  local.config.chatUiCandidate = '0.0.0';
  writeFileSync(manifest, JSON.stringify(local));
  assert.throws(build, /Unexpected chat-ui page candidate/u);
});

test('should reject a second design system alongside the source pane', t => {
  const { dir, build } = fixture(t);
  const second = join(dir, 'node_modules/@sentropic/design-system-svelte');
  mkdirSync(second, { recursive: true });
  writeFileSync(join(second, 'index.js'), 'console.info("second design system");');
  appendFileSync(join(dir, 'src/ui/shell/app.ts'), '\nimport "../../../node_modules/@sentropic/design-system-svelte/index.js";\n');
  assert.throws(build, /no additional Svelte design system/u);
});
