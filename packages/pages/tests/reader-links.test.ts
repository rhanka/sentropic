import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContextOptions, type Page } from 'playwright-core';
import { readerLinkScript } from '../server/reader-links.ts';
import { rawCsp, readerAgentInsertion } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// A link of a published page to another site opens a new tab, and nothing else of the frame's isolation moves.
// The page is served with the server's own policy and script. Its own policy is the one of the Focus exports:
// inline scripts only, so a script FILE of the reader would be blocked there.
// Playwright counts evaluate(), and so every locator, as a user gesture: a test without a click touches nothing first.
const A = 'b0000000-0000-4000-8000-000000000011';
const B = 'b0000000-0000-4000-8000-000000000012';
const raw = `https://${A}.${rawBase}`;
const reader = `${site}/p/${A}`;
const outside = 'https://outside.example';
const focusPolicy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'">`;

async function open(t: TestContext, body: string, options: BrowserContextOptions = {}, gate: { confirmLinks?: true } = {}) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  context.setDefaultTimeout(20_000);
  const shell = createShell(site, rawBase, 'v0');
  const stored = Buffer.from(`<!doctype html><html><head><meta charset="utf-8">${focusPolicy}<title>Private title</title></head><body><h1>Dossier</h1>${body}</body></html>`);
  const { offset, bytes } = readerAgentInsertion(stored, readerLinkScript(site));
  const published = Buffer.concat([stored.subarray(0, offset), bytes, stored.subarray(offset)]);
  const visits: { url: string; referrer: string | undefined }[] = [];
  let framed = 0;
  await context.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (origin === outside || origin === 'http://outside.example') {
      visits.push({ url: request.url(), referrer: (await request.allHeaders()).referer });
      return route.fulfill({ contentType: 'text/html', body: '<h1>Outside</h1>' });
    }
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') return route.fulfill({ json: { releaseId: A, targetOrigin: raw, consentRequired: false, commentsEnabled: false, ...gate } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    if (origin === raw && pathname === '/index.html') {
      framed += 1;
      return route.fulfill({ contentType: 'text/html', body: published, headers: { 'Content-Security-Policy': rawCsp(site) } });
    }
    const response = await shell.render(pathname, pathname.startsWith('/p/') ? pathname.slice(3) : undefined);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  const page = await context.newPage();
  await page.goto(reader);
  for (let attempt = 0; attempt < 100 && !framed; attempt += 1) await delay(100);
  assert.equal(framed, 1, 'the page is shown');
  return { page, context, visits, frame: page.frameLocator('iframe.published-page') };
}

async function opensTab(page: Page, act: () => Promise<void>) {
  const [tab] = await Promise.all([page.waitForEvent('popup', { timeout: 10_000 }), act()]);
  await tab.waitForLoadState();
  return tab;
}

for (const [device, options, act] of [['desktop', {}, 'click'],
  ['phone', { viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true }, 'tap']] as const) {
  test(`a link to another site opens a new tab that knows nothing of the page (${device})`, { timeout: 90_000 }, async (t) => {
    const { page, context, visits, frame } = await open(t, `<style>a{display:block;padding:8px}</style>
      <a target="_blank" rel="noopener" href="${outside}/blank?q=1#part">Blank</a>
      <a target="_blank" rel="opener" referrerpolicy="unsafe-url" href="${outside}/opener"><b>Opener</b></a>
      <a href="${outside}/plain">Plain</a><a target="_top" href="${outside}/top">Top</a>
      <a target="_blank" href="http://outside.example/http">Http</a>`, options);
    for (const [name, url] of [['Blank', '/blank?q=1#part'], ['Opener', '/opener'], ['Plain', '/plain'], ['Top', '/top']] as const) {
      const tab = await opensTab(page, () => frame.getByRole('link', { name })[act]());
      assert.equal(tab.url(), outside + url);
      assert.deepEqual(await tab.evaluate(() => [window.opener, document.referrer]), [null, ''], name);
      assert.equal(page.url(), reader);
      await tab.close();
    }
    const plain = await opensTab(page, () => frame.getByRole('link', { name: 'Http' })[act]());
    assert.equal(plain.url(), 'http://outside.example/http');
    assert.equal(visits.length, 5);
    assert.ok(visits.every(({ referrer }) => referrer === undefined), JSON.stringify(visits));
    assert.equal(context.pages().length, 2);
    await frame.getByRole('heading', { name: 'Dossier' }).waitFor();
  });
}

test('an instance that asks names the other site first', { timeout: 90_000 }, async (t) => {
  const { page, context, visits, frame } = await open(t, `<a href="${outside}/plain">Plain</a>`, {}, { confirmLinks: true });
  const question = page.locator('.reader-navigation');
  await frame.getByRole('link', { name: 'Plain' }).click();
  await question.getByText('outside.example').waitFor();
  assert.equal(context.pages().length, 1);
  await page.getByRole('button', { name: 'Annuler', exact: true }).click();
  await question.waitFor({ state: 'detached' });
  assert.deepEqual(visits, []);
  await frame.getByRole('link', { name: 'Plain' }).click();
  const tab = await opensTab(page, () => page.getByRole('button', { name: 'Valider', exact: true }).click());
  assert.equal(tab.url(), outside + '/plain');
  assert.equal(await tab.evaluate(() => window.opener), null);
});

test('links in the page, to other pages and handled by the page itself open no tab', { timeout: 90_000 }, async (t) => {
  const { page, context, visits, frame } = await open(t, `<a href="#part">Part</a>
    <a target="_blank" href="${site}/p/${B}">Other page</a><a target="_blank" href="https://${B}.${rawBase}/index.html">Raw page</a>
    <a target="_blank" href="javascript:document.title='run'">Script</a><a target="_blank" href="mailto:a@outside.example">Mail</a>
    <a target="_blank" href="data:text/html,x">Data</a><a href="${outside}/handled" id="handled">Handled</a>
    <div style="height:3000px"></div><p id="part">Lower part</p>
    <script>document.getElementById('handled').onclick = (event) => event.preventDefault();</script>`);
  for (const name of ['Other page', 'Raw page', 'Script', 'Mail', 'Data', 'Handled']) await frame.getByRole('link', { name }).click();
  await frame.getByRole('link', { name: 'Part', exact: true }).click();
  await delay(500);
  assert.equal(context.pages().length, 1);
  assert.deepEqual(visits, []);
  assert.equal(page.url(), reader);
  assert.ok(await frame.locator('html').evaluate((root) => root.scrollTop > 0), 'the link inside the page still scrolls');
});

test('a link to this site written with the final dot of its name is left to the page', { timeout: 90_000 }, async (t) => {
  const dotted = new URL(site).host + '.';
  const { context, visits, frame } = await open(t, `<a target="_blank" href="https://${dotted}/p/${B}">Dotted</a>
    <a target="_blank" href="https://outside.example./other">Outside</a><p id="state"></p>
    <script>addEventListener('click', (event) => setTimeout(() => {
      document.getElementById('state').textContent = 'taken: ' + event.defaultPrevented; }));</script>`);
  await frame.getByRole('link', { name: 'Dotted' }).click();
  await frame.getByText('taken: false').waitFor();
  await frame.getByRole('link', { name: 'Outside' }).click();
  await frame.getByText('taken: true').waitFor();
  assert.deepEqual(visits.filter(({ url }) => url.includes('/p/')), []);
  assert.ok(context.pages().every((tab) => !tab.url().includes(dotted)));
});

test('a script of the page opens nothing without a click', { timeout: 90_000 }, async (t) => {
  const request = `parent.postMessage({type:'pages.open-link.v1', url:'${outside}/forged'}, '${site}')`;
  const { page, context, visits, frame } = await open(t, `<a id="link" target="_blank" href="${outside}/synthetic">Link</a><p id="state"></p>
    <script>let runs = 0; setInterval(() => { runs += 1; ${request}; document.getElementById('link').click(); window.open('${outside}/window');
      document.getElementById('state').textContent = 'runs ' + (runs > 2 ? 'many' : 'few'); }, 300);</script>`);
  await delay(3000);
  assert.equal(context.pages().length, 1);
  assert.deepEqual(visits, []);
  // The script did run, and the reader did listen: the same request passes on the first gesture.
  const [tab] = await Promise.all([page.waitForEvent('popup'), frame.getByText('runs many').click()]);
  await tab.waitForLoadState();
  assert.equal(tab.url(), outside + '/forged');
});

test('one click opens one tab at most, only to a web address of another site', { timeout: 90_000 }, async (t) => {
  const refused = [`${site}/p/${B}`, `https://${B}.${rawBase}/`, 'javascript:alert(1)', 'data:text/html,x', `blob:${raw}/x`, 'about:blank',
    'file:///etc/passwd', 'https://user:pass@outside.example/', '//outside.example/', `${outside}/${'a'.repeat(9000)}`];
  const { page, context, visits, frame } = await open(t, `<button id="refused">Refused</button><button id="three">Three</button><script>
    const ask = (url) => parent.postMessage({type:'pages.open-link.v1', url}, '${site}');
    document.getElementById('refused').onclick = () => { for (const url of ${JSON.stringify(refused)}) ask(url); };
    document.getElementById('three').onclick = () => { for (const n of [1, 2, 3]) ask('${outside}/' + n); };</script>`);
  await frame.getByRole('button', { name: 'Refused' }).click();
  await delay(700);
  assert.deepEqual(context.pages().map((tab) => tab.url()), [reader]);
  await Promise.all([page.waitForEvent('popup'), frame.getByRole('button', { name: 'Three' }).click()]);
  await delay(700);
  assert.deepEqual(visits.map(({ url }) => url), [outside + '/1']);
  assert.equal(context.pages().length, 2);
});

test('a script of the page cannot take the reader elsewhere, even on a click', { timeout: 90_000 }, async (t) => {
  const { page, context, visits, frame } = await open(t, `<button>Leave</button><form id="form" target="_top" action="${outside}/form"></form>
    <a id="top" target="_top" href="${outside}/anchor">Hidden</a><p id="done"></p><script>
    document.querySelector('button').onclick = () => {
      const tries = { location: () => { top.location = '${outside}/location'; }, href: () => { parent.location.href = '${outside}/href'; },
        replace: () => top.location.replace('${outside}/replace'), open: () => window.open('${outside}/open', '_top'),
        form: () => document.getElementById('form').submit(), anchor: () => document.getElementById('top').click() };
      for (const run of Object.values(tries)) { try { run(); } catch {} }
      document.getElementById('done').textContent = 'tried';
    };</script>`);
  await frame.getByRole('button', { name: 'Leave' }).click();
  await frame.getByText('tried').waitFor();
  await delay(700);
  assert.equal(page.url(), reader);
  assert.equal(context.pages().length, 1);
  assert.deepEqual(visits, []);
});

test('a timed script gets nothing from a header click or a reader key, and a real click or Enter in the page opens at once', { timeout: 90_000 }, async (t) => {
  const { page, context, visits, frame } = await open(t, `<a href="${outside}/real">Real</a>
    <a href="${outside}/enter">Enter link</a>
    <script>setTimeout(() => {
      parent.postMessage({type:'pages.navigate.v1', artifactId:'${B}', hash:''}, '${site}');
      parent.postMessage({type:'pages.open-link.v1', url:'${outside}/timed'}, '${site}');
    }, 2500);</script>`);
  // A click on the reader header bar and a key in the reader window, both before the timed posts fire.
  await page.mouse.click(720, 16);
  await page.keyboard.press('Tab');
  await delay(3500);
  assert.equal(page.url(), reader, 'the timed posts moved the tab');
  assert.equal(context.pages().length, 1);
  assert.deepEqual(visits, []);
  // A true click in the page, within a second of another header click, opens at once.
  await page.mouse.click(720, 16);
  const [tab] = await Promise.all([page.waitForEvent('popup', { timeout: 10_000 }), frame.getByRole('link', { name: 'Real' }).click()]);
  await tab.waitForLoadState();
  assert.equal(tab.url(), outside + '/real');
  await tab.close();
  // Enter on a link in the page opens it too.
  const [enterTab] = await Promise.all([page.waitForEvent('popup', { timeout: 10_000 }), frame.getByRole('link', { name: 'Enter link' }).press('Enter')]);
  await enterTab.waitForLoadState();
  assert.equal(enterTab.url(), outside + '/enter');
  assert.equal(page.url(), reader);
});

test('a real click opens even when the page cancels or stops the event', { timeout: 90_000 }, async (t) => {
  const { page, context, visits, frame } = await open(t, `<button id="cancelled">Cancelled</button>
    <div id="wrap"><button id="stopped">Stopped</button></div><script>
    const ask = (url) => parent.postMessage({type:'pages.open-link.v1', url}, '${site}');
    document.getElementById('cancelled').onclick = (event) => { event.preventDefault(); ask('${outside}/cancelled'); };
    document.getElementById('wrap').addEventListener('click', (event) => event.stopPropagation());
    document.getElementById('stopped').onclick = () => ask('${outside}/stopped');</script>`);
  for (const [name, url] of [['Cancelled', '/cancelled'], ['Stopped', '/stopped']] as const) {
    const tab = await opensTab(page, () => frame.getByRole('button', { name }).click());
    assert.equal(tab.url(), outside + url);
    await tab.close();
  }
  assert.deepEqual(visits.map(({ url }) => url), [outside + '/cancelled', outside + '/stopped']);
  assert.equal(context.pages().length, 1);
  assert.equal(page.url(), reader);
});
