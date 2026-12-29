import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkVersion, type VersionFile } from '../server/v1/public-rules.ts';

const types: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml' };
const file = (path: string, text: string): VersionFile => ({ path, mimeType: types[path.split('.').at(-1)!] ?? 'image/png',
  size: Buffer.byteLength(text), read: async () => Buffer.from(text) });
const check = (files: Record<string, string>, maxTextMiB = 4) => checkVersion(Object.entries(files).map(([path, text]) => file(path, text)), { maxTextMiB });
/** The codes found in one page, or in one script. */
const codes = async (text: string, path = 'index.html') => (await check({ [path]: text })).reasons.map(({ code }) => code).join();

test('a field for a password or a code is refused, however it is made', async () => {
  for (const html of ['<input type="password">', "<INPUT TYPE=' PassWord '>", '<input type="&#112;assword">', '<input autocomplete="one-time-code">',
    '<input style="-webkit-text-security: disc">', '<style>.a { -webkit-text-security:disc }</style>', '<iframe srcdoc="&lt;input type=password&gt;"></iframe>',
    '<svg><title><input type=password></title></svg>', '<svg></svg><style><input type=password></style>']) {
    assert.equal(await codes(html), 'password_field', html);
  }
});

test('an article that shows such a field as text passes, and an ordinary page too', async () => {
  assert.deepEqual(await check({ 'index.html': '<!doctype html><title>T</title><h1>Forms</h1><pre>&lt;input type="password"&gt; location = x</pre><input name="city"><input type=checkbox name=card-number>',
    'app.js': 'if (field.type === "password") hide(); const { type, password } = form;', 'style.css': 'input[type="password"] { color: red }',
    'data.json': '{"type":"text"}', 'icon.png': 'type="password"' }), { verdict: 'ok', reasons: [] });
});

test('each reason names its file and its line, once', async () => {
  assert.deepEqual(await check({ 'index.html': '<p>\n\n<input type=password>\n<input type=password>' }),
    { verdict: 'refused', reasons: [{ code: 'password_field', path: 'index.html', line: 3 }] });
});

test('a version with too much text is refused', async () => {
  assert.deepEqual(await check({ 'a.html': ' '.repeat(600_000), 'b.js': ' '.repeat(600_000) }, 1), { verdict: 'refused', reasons: [{ code: 'too_large', maxMiB: 1 }] });
  assert.equal((await check({ 'a.html': ' '.repeat(600_000), 'b.png': ' '.repeat(600_000) }, 1)).verdict, 'ok');
});

test('a file that cannot be read gives no verdict', async () => {
  await assert.rejects(checkVersion([{ ...file('a.html', ''), read: async () => { throw new Error('storage lost'); } }], { maxTextMiB: 4 }), /storage lost/);
});
