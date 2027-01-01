import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { buildContentSecurityPolicy, mountStaticUi } from '../src/main.ts';

const shellDir = fileURLToPath(new URL('../src/ui/shell/', import.meta.url));
const installFiles = ['manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-512-maskable.png', 'apple-touch-icon.png'];
const signedOut = { verifyOwnerSession: async () => null } as Parameters<typeof mountStaticUi>[3];

async function servedShell(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-install-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await mkdir(join(dir, 'assets'));
  for (const file of installFiles) await copyFile(join(shellDir, file), join(dir, 'assets', file));
  const app = new Hono();
  mountStaticUi(app, dir, 'https://remote.example.test', signedOut);
  return app;
}

function pngSize(bytes: Buffer, file: string): [number, number] {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', file);
  assert.ok([2, 3].includes(bytes[25]), `${file} colour type ${bytes[25]}`);
  for (let at = 8; at + 12 <= bytes.length;) {
    const type = bytes.subarray(at + 4, at + 8).toString();
    assert.notEqual(type, 'tRNS', file);
    if (type === 'IEND') break;
    at += 12 + bytes.readUInt32BE(at);
  }
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

test('manifest is valid and served with its type to a signed-out visitor', async (t) => {
  const app = await servedShell(t);
  const served = await app.request('/assets/manifest.webmanifest');
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'application/manifest+json');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(served.headers.get('content-security-policy')?.includes("manifest-src 'self'"));
  const manifest = JSON.parse(await served.text()) as Record<string, unknown>;
  assert.equal(manifest.name, 'Sentropic Remote');
  assert.equal(manifest.short_name, 'Remote');
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#ffffff');
  assert.equal(manifest.background_color, '#ffffff');
  assert.deepEqual(manifest.icons, [
    { src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/assets/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ]);
});

test('icons exist with their real size, under 20 KB, on an opaque ground', async (t) => {
  const app = await servedShell(t);
  const expected: Record<string, number> = {
    'icon-192.png': 192, 'icon-512.png': 512, 'icon-512-maskable.png': 512, 'apple-touch-icon.png': 180,
  };
  for (const [file, size] of Object.entries(expected)) {
    const source = await readFile(join(shellDir, file));
    assert.ok(source.length < 20 * 1024, `${file} is ${source.length} bytes`);
    assert.deepEqual(pngSize(source, file), [size, size], file);
    const served = await app.request('/assets/' + file);
    assert.equal(served.status, 200, file);
    assert.equal(served.headers.get('content-type'), 'image/png', file);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), source, file);
  }
});

test('install head tags are present and the viewport line is unchanged', async () => {
  const html = await readFile(join(shellDir, 'index.html'), 'utf8');
  for (const tag of [
    '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">',
    '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">',
    '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#080c10">',
    '<link rel="manifest" href="/assets/manifest.webmanifest">',
    '<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">',
    '<meta name="apple-mobile-web-app-title" content="Remote">',
  ]) assert.ok(html.includes(tag), tag);
  assert.ok(!html.includes('viewport-fit=cover'));
});

test('the policy allows the manifest from the same origin', () => {
  assert.ok(buildContentSecurityPolicy('https://remote.example.test').includes("manifest-src 'self'"));
});
