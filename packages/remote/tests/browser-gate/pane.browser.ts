// Proof of pane A0: the built page in Chromium at 360x640, under the policy of the site, with made-up data.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';

const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url));
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
// The policy as src/main.ts writes it: `main.ts` itself needs the workstation sources, which this run does not have.
const directives = (host: string) => {
  const source = read('src/main.ts').toString().match(/export function buildContentSecurityPolicy[\s\S]*?return \[([\s\S]*?)\]\.join/u)![1];
  return [...source.matchAll(/^\s*(["`])(.*)\1,$/gmu)].map((line) => line[2].replace('${host}', host));
};

test('should mount the real pane on a phone under the policy of the site', { timeout: 60_000 }, async (t) => {
  const server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://localhost').pathname;
    const policy = directives(request.headers.host!);
    assert.equal(policy.length, 5);
    try {
      const body = read('dist/ui' + (path === '/' ? '/index.html' : path));
      response.writeHead(200, { 'content-type': types[path === '/' ? '.html' : extname(path)] ?? 'text/plain', 'content-security-policy': policy.join('; ') }).end(body);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); server.close(); });
  const page = await browser.newPage({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: 'light' });
  const said: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') said.push(message.text()); });
  page.on('pageerror', (error) => said.push(String(error)));
  await page.addInitScript(() => {
    Object.assign(window, { refused: [] });
    document.addEventListener('securitypolicyviolation', (event) =>
      (window as unknown as { refused: string[] }).refused.push(`${event.violatedDirective} ${event.sourceFile}:${event.lineNumber}`));
  });
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/#pane-proof`);
  await page.locator('[data-zone="activity"]').waitFor();
  await page.screenshot({ path: '/shots/pane-360x640.png', animations: 'disabled' });

  const measured = await page.evaluate(() => {
    const box = (selector: string) => { const r = document.querySelector(selector)!.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); };
    const inside = [...document.querySelectorAll<HTMLElement>('#pane-proof *')];
    return {
      pane: box('#pane-proof'), shell: box('#pane-proof aside'), tree: box('[data-zone=tree]'), activity: box('[data-zone=activity]'),
      separator: box('[role=separator]'), pageWidth: document.documentElement.scrollWidth, pageHeight: document.documentElement.scrollHeight,
      small: [...document.querySelectorAll('#pane-proof button')].filter((b) => b.getBoundingClientRect().height < 44).length,
      buttons: document.querySelectorAll('#pane-proof button').length,
      indents: [...document.querySelectorAll('[data-row]')].map((row) => Math.round(row.getBoundingClientRect().x)),
      styled: inside.filter((el) => el.hasAttribute('style')).map((el) => `${el.className}: ${el.getAttribute('style')}`),
      stored: Object.keys(localStorage),
    };
  });
  console.log(JSON.stringify(measured));

  // The text of a workstation stays text: no element of it, nothing run.
  const text = await page.evaluate(() => ({
    made: document.querySelectorAll('#pane-proof img, #pane-proof b').length, title: document.title,
    shown: [...document.querySelectorAll('#pane-proof *')].filter((el) => el.children.length === 0 && el.textContent!.includes('<img src=x')).length,
  }));
  console.log(JSON.stringify(text));
  assert.equal(text.made, 0);
  assert.equal(text.title, 'Sentropic Remote');
  assert.ok(text.shown >= 3);

  // Update, keys and removal, without Svelte in the page.
  await page.evaluate(() => (document.querySelector('[data-row^="workspace:t1/w1"] button[aria-current], [data-row^="workspace:t1/w1"] > button:last-of-type') as HTMLElement).click());
  await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#pane-proof [role=tab]')][1].click());
  await page.getByText('Collect the figures').waitFor();
  await page.locator('[role=separator]').focus();
  await page.keyboard.press('End');
  assert.equal(await page.locator('[role=separator]').getAttribute('aria-valuenow'), '50');
  await page.waitForTimeout(50);
  console.log('activity at 50 %:', await page.evaluate(() => Math.round(document.querySelector('[data-zone=activity]')!.getBoundingClientRect().height)));
  await page.evaluate(() => (window as unknown as { paneProof: { unmount(): Promise<void> } }).paneProof.unmount());
  assert.equal(await page.evaluate(() => document.querySelector('#pane-proof')!.childElementCount), 0);
  const refused = await page.evaluate(() => (window as unknown as { refused: string[] }).refused);
  console.log(JSON.stringify({ refused, said }));
  assert.deepEqual(refused, []);
  assert.deepEqual(said, []);
});
