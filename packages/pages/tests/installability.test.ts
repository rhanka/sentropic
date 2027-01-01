import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { createShell, shellFiles } from '../shell/svelte/host.ts';

const assetsDir = fileURLToPath(new URL('../shell/svelte/assets/', import.meta.url));
const iconFiles = ['icon-192.png', 'icon-512.png', 'icon-512-maskable.png', 'apple-touch-icon.png'];
const pageId = '123e4567-e89b-42d3-a456-426614174000';

async function shell(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'pages-install-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true, force: true }); });
  for (const file of ['manifest.webmanifest', ...iconFiles]) await copyFile(join(assetsDir, file), join(dir, file));
  return createShell('https://pages.example.test', 'raw.example.test', 'v0', dir);
}

function pngSize(bytes: Buffer): [number, number] {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  // Colour type 2 (RGB) or 3 (palette), and no tRNS chunk: fully opaque.
  assert.ok([2, 3].includes(bytes[25]), `colour type ${bytes[25]}`);
  for (let at = 8; at + 12 <= bytes.length;) {
    const type = bytes.subarray(at + 4, at + 8).toString();
    assert.notEqual(type, 'tRNS');
    if (type === 'IEND') break;
    at += 12 + bytes.readUInt32BE(at);
  }
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

test('manifest is valid and served with its type to a signed-out visitor', async (t) => {
  const served = await (await shell(t)).render('/manifest.webmanifest');
  assert.ok(served);
  assert.equal(served.headers.get('content-type'), 'application/manifest+json');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  const manifest = JSON.parse(Buffer.from(await served.arrayBuffer()).toString()) as Record<string, unknown>;
  assert.equal(manifest.name, 'Sentropic Pages');
  assert.equal(manifest.short_name, 'Pages');
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#ffffff');
  assert.equal(manifest.background_color, '#ffffff');
  assert.deepEqual(manifest.icons, [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ]);
});

test('icons exist with their real size, under 20 KB, on an opaque ground', async (t) => {
  const expected: Record<string, number> = {
    'icon-192.png': 192, 'icon-512.png': 512, 'icon-512-maskable.png': 512, 'apple-touch-icon.png': 180,
  };
  const instance = await shell(t);
  for (const file of iconFiles) {
    const source = await readFile(join(assetsDir, file));
    assert.ok(source.length < 20 * 1024, `${file} is ${source.length} bytes`);
    const [width, height] = pngSize(source);
    assert.equal(width, expected[file], file);
    assert.equal(height, expected[file], file);
    const served = await instance.render('/' + file);
    assert.ok(served, file);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), source);
  }
});

test('maskable icon stays inside the 80% safe circle', async () => {
  const bytes = await readFile(join(assetsDir, 'icon-512-maskable.png'));
  const [w, h] = pngSize(bytes);
  assert.ok(bytes[24] === 8 && bytes[28] === 0);
  const ct = bytes[25], bpp = ct === 3 ? 1 : 3, stride = w * bpp, idats: Buffer[] = [];
  let palette: Buffer | undefined;
  for (let at = 8; at + 12 <= bytes.length;) {
    const len = bytes.readUInt32BE(at), type = bytes.subarray(at + 4, at + 8).toString();
    if (type === 'PLTE') palette = bytes.subarray(at + 8, at + 8 + len);
    else if (type === 'IDAT') idats.push(bytes.subarray(at + 8, at + 8 + len));
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats)), px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) for (let x = 0, f = raw[y * (stride + 1)]; x < stride; x++) {
    const a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y > 0 ? px[(y - 1) * stride + x] : 0, c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
    const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
    px[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]) & 255;
  }
  const rgb = (x: number, y: number) => { const i = ct === 3 ? px[y * stride + x] * 3 : y * stride + x * 3, s = ct === 3 ? palette! : px; return `${s[i]},${s[i + 1]},${s[i + 2]}`; };
  const ground = rgb(0, 0), cx = (w - 1) / 2, cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.hypot(x - cx, y - cy) > 205) assert.equal(rgb(x, y), ground, `(${x},${y})`);
});

test('install head tags are on the list, theme-color is also on a page', async (t) => {
  const instance = await shell(t);
  const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  const light = '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">';
  const dark = '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#080c10">';
  const list = Buffer.from(await (await instance.render('/'))!.arrayBuffer()).toString();
  for (const tag of [viewport, light, dark, '<link rel="manifest" href="/manifest.webmanifest">', '<link rel="apple-touch-icon" href="/apple-touch-icon.png">', '<meta name="apple-mobile-web-app-title" content="Pages">']) assert.ok(list.includes(tag), tag);
  assert.ok(!list.includes('viewport-fit=cover'));
  // A published page keeps theme-color, but drops manifest/apple tags.
  for (const html of [
    Buffer.from(await (await instance.render(`/p/${pageId}`, pageId))!.arrayBuffer()).toString(),
    Buffer.from(await (await createShell('https://pages.example.test', 'raw.example.test', 'pg0').render('/', pageId))!.arrayBuffer()).toString(),
  ]) {
    for (const tag of ['<link rel="icon" href="/favicon.ico">', viewport, light, dark]) assert.ok(html.includes(tag), tag);
    for (const absent of ['viewport-fit=cover', 'rel="manifest"', 'apple-touch-icon', 'apple-mobile-web-app-title']) assert.ok(!html.includes(absent), absent);
  }
});

test('manifest and icons are not served on a page address', async (t) => {
  const v0 = await shell(t);
  const pg0 = createShell('https://pages.example.test', 'raw.example.test', 'pg0');
  for (const file of ['manifest.webmanifest', ...iconFiles]) {
    assert.equal(await v0.render('/' + file, pageId), undefined, `v0 /${file}`);
    assert.equal(await pg0.render('/' + file, pageId), undefined, `pg0 /${file}`);
  }
});

test('/raw content is unchanged and the CSP still allows same-origin icons', async (t) => {
  const instance = await shell(t);
  assert.equal(await instance.render('/raw'), undefined);
  assert.equal(await instance.render('/raw/index.html'), undefined);
  assert.ok([...shellFiles.keys()].every((path) => !path.startsWith('/raw')));
  assert.ok(instance.csp().includes("default-src 'none'"));
  assert.ok(instance.csp().includes("img-src 'self'"));
  // Without manifest-src the fetch falls back to default-src 'none' and
  // Chrome refuses the manifest: the app could never be offered.
  assert.ok(instance.csp().includes("manifest-src 'self'"));
});
