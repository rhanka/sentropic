import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Response } from 'playwright-core';
import { controlReaderBridge } from '../shell/svelte/src/reader-bridge.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { startPagesFixture } from './fixtures/static-page/hosts.ts';

const fixture = (file: string) => new URL(`./fixtures/static-page/${file}`, import.meta.url);
const sandbox = 'allow-scripts allow-same-origin';
const useClipboard = ['clipboard-read', 'clipboard-write'];

async function assertHandoffCookie(response: Response, name: string) {
  const cookies = (await response.headersArray()).filter((header) => header.name.toLowerCase() === 'set-cookie');
  const cookie = cookies.find(({ value }) => value.startsWith(name + '='));
  assert.ok(cookie, `missing ${name}`);
  assert.match(cookie.value, /; Secure; HttpOnly; Path=\/; SameSite=Lax(?:;|$)/);
  assert.doesNotMatch(cookie.value, /;\s*Domain=/i);
}

test('reader bridge accepts only a validated activation from its own frame', { timeout: 5_000 }, async () => {
  const sent: unknown[] = [];
  const source = { postMessage: (...args: unknown[]) => sent.push(args) };
  const anotherFrame = {};
  const scope = {
    artifactId: 'artifact', releaseId: 'release', targetOrigin: 'https://content.example.test', channel: 'stable' as const,
  };
  const activations: unknown[] = [];
  let ready = 0;
  let frame: HTMLIFrameElement | undefined;
  const listener = controlReaderBridge(
    () => frame,
    scope,
    { activateReader: async (input) => {
      activations.push(input);
      return { flowId: 'flow', ticketId: 'ticket', targetOrigin: scope.targetOrigin };
    } },
    () => { ready++; },
    () => assert.fail('unexpected reader failure'),
  );
  const event = (data: unknown, from = source as object, origin = scope.targetOrigin) =>
    listener({ data, source: from, origin } as MessageEvent);
  const nonce = { type: 'reader-nonce', nonce: 'a'.repeat(43) };
  const active = { type: 'reader-active' };
  await event(nonce);
  frame = { contentWindow: source } as unknown as HTMLIFrameElement;
  await event(nonce, anotherFrame);
  await event(nonce, source, 'https://another.example.test');
  await event({ ...nonce, targetOrigin: 'https://another.example.test' });
  await event({ type: 'reader-unknown' });
  await event({ ...nonce, nonce: 'short' });
  await event(active);
  assert.deepEqual(activations, []);
  assert.equal(ready, 0);

  await event(nonce);
  assert.deepEqual(activations, [{ ...scope, nonce: nonce.nonce }]);
  assert.deepEqual(sent, [[{ type: 'reader-ticket', flowId: 'flow', ticketId: 'ticket' }, scope.targetOrigin]]);
  await event(active, anotherFrame);
  await event({ ...active, extra: true });
  assert.equal(ready, 0);
  await event(active);
  await event(nonce);
  await event(active);
  assert.equal(activations.length, 1);
  assert.equal(ready, 1);
});

test('PG-0 publishes and reads ordinary HTML and Focus at mobile widths', { timeout: 120_000 }, async (t) => {
  let launching: Promise<Browser> | undefined;
  t.after(async () => {
    const browser = await launching?.catch(() => undefined);
    if (!browser) return;
    try {
      await Promise.all(browser.contexts().map((context) => context.close()));
    } finally {
      await browser.close();
    }
  });
  const options = await browserOptions(t);
  t.signal.throwIfAborted();
  const hosts = await startPagesFixture(t);
  t.signal.throwIfAborted();
  launching = chromium.launch({
    ...options,
    args: [...options.args ?? [], '--host-resolver-rules=MAP *.test 127.0.0.1', '--no-proxy-server'],
  });
  const browser = await launching;
  t.signal.throwIfAborted();
  assert.match(await readFile(fixture('build-report.txt'), 'utf8'), /^RESULT: ok$/m);

  const publisher = await browser.newContext({ ignoreHTTPSErrors: true, permissions: useClipboard });
  const upload = await publisher.newPage();
  await hosts.signIn(upload, 'publisher');

  const reader = await browser.newContext({
    ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  const page = await reader.newPage();
  const [loginResponse] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/auth/login'),
    hosts.signIn(page, 'commenter', { mobile: true }),
  ]);
  await assertHandoffCookie(loginResponse, '__Host-pages_preauth');

  for (const { file, title, heading } of [
    { file: 'index.html', title: 'Field notes', heading: 'Field notes' },
    { file: 'study.html', title: 'Focus study', heading: /clé d'accès/i },
  ]) {
    let aborted = false;
    await t.test(title, { timeout: 30_000 }, async (scenario) => {
      scenario.after(() => { aborted = scenario.signal.aborted; });
      const site = await upload.goto(hosts.site);
      assert.match(site!.headers()['content-security-policy'], /connect-src 'self'; frame-src 'none'/);
      await upload.getByLabel('Workspace').selectOption('workspace-publisher');
      await upload.getByLabel('Title').fill(title);
      await upload.getByRole('button', { name: /^(Prepare upload|Préparer l’envoi)$/ }).click();
      const [staging] = await Promise.all([
        publisher.waitForEvent('page'),
        upload.getByRole('link', { name: /^(Open upload page|Ouvrir la page d’envoi)$/ }).click(),
      ]);
      assert.equal(await staging.evaluate(() => window.opener), null);
      assert.equal(new URL(staging.url()).origin, hosts.site);
      const stageFiles = async (files: Parameters<ReturnType<typeof staging.getByLabel>['setInputFiles']>[0]) => {
        await staging.getByLabel('Files').setInputFiles(files);
        await staging.getByRole('button', { name: 'Upload files' }).click();
      };
      if (file === 'index.html') {
        await stageFiles(fileURLToPath(fixture('build-report.txt')));
        await staging.getByText('File type is outside pages-site.v2.').waitFor();
        assert.equal(hosts.stagedWrites, 0);
        await stageFiles({ name: 'notes.html', mimeType: 'text/html', buffer: Buffer.from('<p>Draft</p>') });
        await staging.getByText('Uploaded notes.html').waitFor();
        await upload.getByRole('button', { name: 'Review files', exact: true }).click();
        await upload.getByText('Add index.html before publishing.').waitFor();
        assert.equal(await upload.getByRole('button', { name: 'Publish page' }).isDisabled(), true);
        assert.equal(hosts.releases.size, 0);
        assert.equal(hosts.publishCalls, 0);
      }
      const bytes = await readFile(fixture(file));
      await stageFiles({ name: 'index.html', mimeType: 'text/html', buffer: bytes });
      await staging.getByText('Uploaded index.html').waitFor();
      const uploadPath = new URL(staging.url()).pathname;
      await staging.close();
      await upload.getByRole('button', { name: 'Review files', exact: true }).click();
      await upload.getByRole('listitem').filter({ hasText: 'index.html' }).waitFor();
      await upload.getByRole('button', { name: 'Publish page' }).click();
      await upload.getByRole('button', { name: 'Copy Pages link' }).click();
      await upload.getByText('Link copied.').waitFor();
      const link = await upload.evaluate(() => navigator.clipboard.readText());
      const artifactId = new URL(link).hostname.split('.')[0];
      assert.equal(link, `${hosts.pageOrigin(artifactId)}/`);
      assert.equal((await upload.getByRole('link', { name: /^(Open published page|Ouvrir la page publiée)$/ }).getAttribute('href')), link);
      assert.deepEqual(hosts.releases.get(artifactId)?.files.get('index.html')?.bytes, bytes);

      const raw = hosts.rawOrigin(artifactId);
      assert.equal(await hosts.status(raw, '/index.html'), 401);
      const requests: string[] = [];
      const trackRequest = (request: { url(): string }) => requests.push(request.url());
      page.on('request', trackRequest);
      scenario.after(() => { page.off('request', trackRequest); });
      // Opening the link records the reader consent: no button, and the grant
      // request precedes every request to the raw origin.
      const [start, shell, response] = await Promise.all([
        page.waitForResponse(`${link}_session/start`), page.goto(link), page.waitForResponse(`${raw}/index.html`),
      ]);
      assert.match(shell!.headers()['content-security-policy'], new RegExp(`connect-src 'self'; frame-src ${raw.replaceAll('.', '\\.')}(?:;|$)`));
      await assertHandoffCookie(start, '__Host-pages_prehandoff');
      assert.equal(await page.getByRole('button', { name: 'Allow', exact: true }).count(), 0);
      const granted = requests.findIndex((url) => url === `${link}reader-consents/grant`);
      assert.ok(granted >= 0, 'no consent grant request');
      assert.ok(requests.findIndex((url) => url.startsWith(raw)) > granted, 'the raw origin was reached before consent');
      for (const path of ['/_session/start', '/_session/mint', '/_session/accept']) {
        assert.equal(requests.some((url) => new URL(url).pathname === path), true, path);
      }
      assert.deepEqual(
        (await reader.cookies([hosts.site, link, raw])).filter(({ name }) => name.startsWith('__Host-pages_'))
          .map(({ name, domain, secure, httpOnly, sameSite, path }) =>
            ({ name, domain, secure, httpOnly, sameSite, path })).sort((a, b) => a.name.localeCompare(b.name)),
        [
          { name: '__Host-pages_artifact_session', domain: new URL(link).hostname, secure: true, httpOnly: true, sameSite: 'Lax', path: '/' },
          { name: '__Host-pages_session', domain: new URL(hosts.site).hostname, secure: true, httpOnly: true, sameSite: 'Lax', path: '/' },
        ],
      );
      assert.equal(response.status(), 200);
      assert.deepEqual(await response.body(), bytes);
      assert.match(response.headers()['content-security-policy'], /script-src 'self' 'unsafe-inline'/);
      assert.equal(response.headers()['content-security-policy'].split('frame-ancestors ')[1], new URL(link).origin);
      assert.equal(response.headers()['permissions-policy'], 'publickey-credentials-get=(), publickey-credentials-create=()');
      assert.doesNotMatch((await response.request().allHeaders()).cookie ?? '', /__Host-pages_/);
      assert.match((await response.request().allHeaders()).cookie ?? '', /__Host-artifacts_grant=/);
      assert.deepEqual(await page.locator('iframe').evaluateAll((frames) => frames.map((frame) =>
        [new URL((frame as HTMLIFrameElement).src).pathname, frame.getAttribute('sandbox'), (frame as HTMLIFrameElement).hidden])),
      [['/_reader/bridge', sandbox, true], ['/index.html', sandbox, false]]);
      const artifact = page.frameLocator('iframe[title="Published page"]');
      await artifact.getByRole('heading', { level: 1, name: heading }).waitFor();
      for (const width of [390, 360, 320, 430]) {
        await page.setViewportSize({ width, height: 844 });
        const frameWidth = await page.locator('iframe[title="Published page"]').evaluate((frame) => frame.clientWidth);
        assert.equal(await page.locator('html').evaluate((html) => html.scrollWidth), width);
        assert.equal(await artifact.locator('html').evaluate((html) => html.scrollWidth), frameWidth);
      }
      if (file === 'study.html') {
        const answer = artifact.getByRole('radio', { name: /Clé partout tout de suite/ }).first();
        await answer.press('Enter');
        assert.equal(await answer.getAttribute('aria-checked'), 'true');
        await artifact.locator('#study-answer-copy').click();
        await artifact.locator('#study-answer-hint').filter({ hasText: /Réponse copiée|ligne est sélectionnée/ }).waitFor();
      }

      await page.reload();
      await artifact.getByRole('heading', { level: 1, name: heading }).waitFor();
      for (const origin of [new URL(link).origin, raw]) {
        assert.equal(await hosts.status(origin, uploadPath), 404);
      }
      const viewer = await browser.newContext({ ignoreHTTPSErrors: true });
      try {
        const view = await viewer.newPage();
        await hosts.signIn(view, 'viewer');
        await view.goto(link);
        await view.frameLocator('iframe[title="Published page"]').getByRole('heading', { level: 1, name: heading }).waitFor();
      } finally {
        await viewer.close();
      }
      await page.setViewportSize({ width: 390, height: 844 });
    });
    if (aborted) break;
  }
});
