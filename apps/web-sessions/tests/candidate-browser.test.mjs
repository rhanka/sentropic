import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const packaged = resolve('artifacts-candidate/sessions-ia');
const origin = 'https://copilot.cloud.microsoft/*';

async function withExtension(extension, profile, run) {
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', executablePath: process.env.CHROMIUM_PATH, locale: 'en-US',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const [worker] = context.serviceWorkers();
    const extensionWorker = worker ?? await context.waitForEvent('serviceworker');
    assert.equal(new URL(extensionWorker.url()).protocol, 'chrome-extension:');
    await run(context, new URL('panel.html', extensionWorker.url()).href);
  } finally { await context.close(); }
}

test('ships a loadable extension and previews three sanitized snapshots before saving', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'web-sessions-'));
  try {
    await withExtension(packaged, join(temp, 'clean'), async (context, address) => {
      const [panel] = context.pages();
      await panel.goto(address);
      await panel.getByText('No site turned on').waitFor();
      const manifest = JSON.parse(await readFile(join(packaged, 'manifest.json'), 'utf8'));
      await panel.getByText(manifest.version, { exact: true }).waitFor();
      await panel.getByRole('button', { name: 'Open example' }).click();
      await panel.getByLabel('Comment', { exact: true }).fill('Explain the opening time.');
      await panel.getByRole('button', { name: 'Add comment' }).click();
      await panel.getByText(/Whole page\s+Explain the opening time/).waitFor();
      assert.ok(await panel.getByRole('button', { name: 'Send', exact: true }).isDisabled());
    });
    const extension = join(temp, 'granted');
    await cp(packaged, extension, { recursive: true });
    const manifestPath = join(extension, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    // Chromium's own consent dialog remains a manual check. Pregrant only the fixture host here.
    manifest.host_permissions = [origin];
    manifest.optional_host_permissions = [];
    await writeFile(manifestPath, JSON.stringify(manifest));
    await withExtension(extension, join(temp, 'prepared'), capture);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

async function capture(context, address) {
    // The extension's own files must stay reachable: only web addresses are answered by the test.
    await context.route(/^https?:/, route => route.request().url().startsWith('https://copilot.cloud.microsoft/')
      ? route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>SecretTitle</title>
        <main><p class="SecretClass 765431" data-SecretAttr="SecretValue" data-testid="SecretTest"
          title="SecretTitle" aria-label="SecretName">SecretConversation 765432</p>
        <a href="https://secret.example/path">SecretLink</a>
        <button>Send</button><button>Send SecretName 765433</button>
        <iframe src="https://secret.example/765434"></iframe><input value="SecretInput">
        <secret-custom-tag role="SecretRole"></secret-custom-tag></main>` }) : route.abort());
    const [site] = context.pages();
    await site.goto('https://copilot.cloud.microsoft/chat/765435?secret=SecretQuery');
    const panel = await context.newPage();
    const problems = [];
    panel.on('pageerror', error => problems.push(error.message));
    panel.on('console', message => { if (message.type() === 'error') problems.push(message.text()); });
    await panel.goto(address);
    await panel.evaluate(origin => chrome.storage.local.set({ grants: { [origin]: Date.now() + 60_000 } }), origin);
    await site.bringToFront();
    await panel.reload();
    const start = panel.getByRole('button', { name: 'Save structure' });
    await start.waitFor({ timeout: 5000 }).catch(async () => assert.fail(
      `panel: ${await panel.locator('main').innerText()} | errors: ${problems.join(' ; ')}`));
    await start.click();
    await panel.getByRole('button', { name: 'Capture answer', exact: true }).waitFor();
    await site.getByRole('main').evaluate(main => main.append(document.createElement('article')));
    await panel.getByRole('button', { name: 'Capture answer', exact: true }).click();
    await panel.getByRole('button', { name: 'Capture end' }).waitFor();
    await site.getByRole('main').evaluate(main => main.append(document.createElement('footer')));
    await panel.getByRole('button', { name: 'Capture end' }).click();
    const preview = await panel.getByRole('textbox', { name: 'Page structure preview' }).inputValue();
    assert.doesNotMatch(preview, /secret|76543[1-5]/i);
    assert.match(preview, /"######"/);
    assert.match(preview, /"label": "Send"/);
    assert.match(preview, /"path": "\/chat\/<id>"/);
    const result = JSON.parse(preview);
    assert.deepEqual(result.snapshots.map(snapshot => snapshot.stage), ['waiting', 'answering', 'finished']);
    assert.ok(!result.snapshots[0].page.elements.some(element => element.tag === 'article'));
    assert.ok(!result.snapshots[1].page.elements.some(element => element.tag === 'footer'));
    assert.ok(result.snapshots[1].page.elements.some(element => element.tag === 'article'));
    assert.ok(result.snapshots[2].page.elements.some(element => element.tag === 'footer'));
    const save = panel.getByRole('button', { name: 'Save JSON' });
    assert.ok(await save.isDisabled());
    await panel.getByRole('checkbox', { name: 'I reviewed the preview' }).check();
    const download = panel.waitForEvent('download');
    await save.click();
    assert.equal(await readFile(await (await download).path(), 'utf8'), preview);
}
