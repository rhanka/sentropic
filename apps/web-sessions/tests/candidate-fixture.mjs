import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { fixturePage, sites } from './pages/candidate.mjs';

const shortWait = 1_800;
export const button = (page, name) => page.getByRole('button', { name, exact: true });
export const visible = (page, text) => page.getByText(text, { exact: true }).first().waitFor();

export async function activateWithSiteInFront(panel, name) {
  // The test panel is a background tab when an action needs the site to stay active.
  const control = button(panel, name);
  await control.waitFor();
  assert.ok(await control.isEnabled(), `${name} is enabled`);
  await control.press('Enter');
}

export async function clickWithSiteInFront(control, page) {
  await control.waitFor();
  assert.ok(await control.isEnabled());
  await control.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const box = await control.boundingBox();
  assert.ok(box, 'The panel control has a mouse target');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

export async function runCandidate(run) {
  const temp = await mkdtemp(join(tmpdir(), 'web-sessions-flow-'));
  const extension = join(temp, 'extension');
  let context;
  let panel;
  const errors = [];
  try {
    await cp(resolve('artifacts-candidate/sessions-ia'), extension, { recursive: true });
    const path = join(extension, 'manifest.json');
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    manifest.host_permissions = sites.map(site => new URL(site.address).origin + '/*');
    manifest.optional_host_permissions = [];
    await writeFile(path, JSON.stringify(manifest));
    context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      channel: 'chromium', executablePath: process.env.CHROMIUM_PATH, locale: 'fr-FR', viewport: { width: 1200, height: 850 },
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    context.setDefaultTimeout(shortWait);
    context.setDefaultNavigationTimeout(shortWait);
    const pages = new Map(sites.map(site => [site.address, fixturePage(site)]));
    await context.route(/^https?:/, route => {
      const html = pages.get(route.request().url());
      return html ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }) : route.abort();
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    assert.equal(new URL(worker.url()).protocol, 'chrome-extension:');
    async function openPanel() {
      panel = await context.newPage();
      panel.on('pageerror', error => errors.push(error.message));
      panel.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      await panel.goto(new URL('panel.html', worker.url()).href);
      return panel;
    }
    await run(context, await openPanel(), openPanel, worker);
  } catch (error) {
    const contents = await panel?.locator('main').innerText({ timeout: 500 }).catch(() => '(unavailable)');
    console.error(`Panel text:\n${contents ?? '(unopened)'}\nConsole errors:\n${errors.join('\n') || '(none)'}`);
    throw error;
  } finally {
    try { await context?.close(); } finally { await rm(temp, { recursive: true, force: true }); }
  }
}

export async function installFixtureClock(worker, address) {
  await worker.evaluate(async expected => {
    const [tab] = (await chrome.tabs.query({})).filter(candidate => candidate.url === expected);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: 'ISOLATED',
      func: () => {
        // Only this fixture's extension world sees the page-controlled time offset.
        const now = Date.now;
        Date.now = () => now() + Number(document.documentElement.dataset.fixtureClock ?? 0);
      },
    });
  }, address);
}

export async function advanceQuietTime(site) {
  await site.evaluate(() => {
    const data = document.documentElement.dataset;
    data.fixtureClock = String(Number(data.fixtureClock ?? 0) + 45_001);
  });
}

export async function stopWorker(context, page, extensionOrigin) {
  const cdp = await context.newCDPSession(page);
  try {
    const versions = new Map();
    let stopped;
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updates }) => {
      for (const version of updates) {
        if (version.scriptURL === extensionOrigin + 'worker.js') versions.set(version.versionId, version);
        if (versions.get(version.versionId)?.runningStatus === 'stopped') stopped?.();
      }
    });
    await cdp.send('ServiceWorker.enable');
    const running = [...versions.values()].find(version => version.runningStatus === 'running');
    assert.ok(running, 'The extension worker is running before the browser stops it');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Chromium did not stop the extension worker')), shortWait);
      stopped = () => { clearTimeout(timer); resolve(); };
      cdp.send('ServiceWorker.stopWorker', { versionId: running.versionId }).catch(error => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } finally { await cdp.detach(); }
}

// Inspect the closed teaching overlay in Chromium, then pick each control with trusted mouse input.
export async function teachControls(panel, site, cdp, config) {
  await activateWithSiteInFront(panel, 'Montrer au plugin');
  await visible(panel, 'Sélectionnez les commandes dans l’onglet de la conversation.');
  await site.bringToFront();
  await site.evaluate(() => window.synthetic.showStop(true));
  async function findOverlay() {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const all = node => [node, ...(node.children ?? []).flatMap(all)];
    return all(root).flatMap(node => node.shadowRoots ?? []).find(node => node.shadowRootType === 'closed');
  }
  async function overlayButton(index) {
    // The panel announces the lesson before the page has drawn it.
    const limit = Date.now() + shortWait;
    let shadow = await findOverlay();
    while (!shadow && Date.now() < limit) { await site.waitForTimeout(50); shadow = await findOverlay(); }
    assert.ok(shadow, 'Teaching overlay is present');
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: shadow.nodeId, selector: 'button' });
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId: nodeIds[index] });
    const [left, top, , , right, bottom] = model.border;
    await site.mouse.click((left + right) / 2, (top + bottom) / 2);
  }
  for (const key of ['composer', 'send', 'user', 'assistant', 'stop']) {
    await overlayButton(0);
    const target = await site.locator(config.selectors[key]).boundingBox();
    assert.ok(target, `Visible ${key} on ${config.name}`);
    await site.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
  }
  await overlayButton(0);
  await site.evaluate(() => window.synthetic.showStop(false));
  const origin = new URL(config.address).origin + '/*';
  await panel.waitForFunction(async pattern => !!(await chrome.storage.local.get('recipes')).recipes?.[pattern], origin, { polling: 25 });
}
