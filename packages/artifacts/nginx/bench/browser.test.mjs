// T7 in a real browser, in the repository's Playwright image: i = inserted script, r = reader script it loads, o = the page's own script.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { ORDER } from './pages.mjs';

const root = '/ms-playwright', shell = fs.readdirSync(root, { recursive: true }).find((file) => file.endsWith('/chrome-headless-shell'));
for (const key of Object.keys(ORDER)) {
  test(`T7 ${key}: the inserted scripts run before the page's own`, () => {
    const options = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--timeout=10000', '--dump-dom', `http://nginx:8082/file/${key}`];
    const { stdout, stderr } = spawnSync(`${root}/${shell}`, options, { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 << 20 });
    assert.equal(/<html[^>]* data-order="([^"]*)"/.exec(stdout)?.[1], 'iro', `${stdout.slice(0, 200)} ${stderr.slice(-300)}`);
    if (key === 'order-accents.html') assert.ok(stdout.includes('<title>Café, crème brûlée</title>')); // what precedes <html> is not in the dump
  });
}
