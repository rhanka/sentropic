import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { words } from '../../src/ui/chat/words.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser } from '../fixtures/live/chromium.ts';
import { capabilities } from '../fixtures/ui/site.ts';
import { pageOf, saveMenuTest, tape } from '../fixtures/ui/tape.ts';

const title = 'Relecture du menu';
const fr = (key: keyof typeof messages) => messages[key].fr;
const nodeId = 'desk';
const identity = { sid: 'menu', incarnation: 'fixture-instance', generation: 3 };
const run = tape('menu');
run.user('Après une reprise, le fil revient mais le terminal reste vide. Tu peux regarder ?');
run.words('La reprise garde le curseur du terminal. J’ai ajouté un test qui coupe le broker et vérifie que la sortie reprend au bon endroit.');
run.done();

async function projection(page: Page, empty = false, approval = false) {
  page.setDefaultTimeout(7000);
  const acquires: Record<string, unknown>[] = [];
  const posted: { content: unknown; epoch: string }[] = [];
  const answered: { decision: unknown; argsDigest: string; epoch: string }[] = [];
  const events = approval ? saveMenuTest({
    detail: 'Ajouter le test du focus du menu ?', approvalId: 'handle-menu-test', argsDigest: 'a'.repeat(64),
    target: JSON.stringify({ file_path: 'tests/menu-focus.spec.ts', content: 'test("Escape restores focus", checkFocus);' }),
  }) : empty ? [] : run.events;
  await page.route('**/bootstrap', route => route.fulfill({ json: {
    cursor: 'fixture-start',
    events: [
      { streamId: 'view:1', eventType: 'status', sequence: 1, data: {
        ...capabilities, completePermissionContext: 'installed-qualified', permissionResponse: 'installed-qualified',
      } },
      ...pageOf(events).map((event, index) => ({ ...event, sequence: index + 1 })),
    ],
  } }));
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (new URL(String(input), location.href).pathname.endsWith('/stream')) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('event: stream_ready\ndata: {"data":{"resync":false}}\n\n'));
            init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
          },
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return fetch(input, init);
    };
  });
  await page.route('**/messages', route => {
    const request = route.request();
    const headers = request.headers();
    posted.push({ content: request.postDataJSON().content, epoch: headers['x-remote-epoch'] });
    return route.fulfill({ json: { inputId: headers['idempotency-key'], disposition: 'applied' } });
  });
  await page.route('**/answers', route => {
    const request = route.request();
    const { approvalId, decision, argsDigest } = request.postDataJSON();
    answered.push({ decision, argsDigest, epoch: request.headers()['x-remote-epoch'] });
    return route.fulfill({ json: { approvalId, disposition: 'applied' } });
  });
  await page.routeWebSocket('**/ws/v1', socket => {
    let seq = 0;
    let listed = false;
    let epoch = 0;
    const emit = (frame: object) => socket.send(JSON.stringify({ v: 1, s: ++seq, ...frame }));
    const hint = (controlGrant: boolean) => emit({
      t: 'conn.state', ch: 0, mode: 'full', control: 'active', latches: [], brokerFencePending: false, persisted: true,
      stateGeneration: '1', controlFromSiteSession: true, controlGrant,
    });
    socket.onMessage(data => {
      const request = JSON.parse(String(data));
      const { ch } = request;
      if (request.t === 'credit' && ch === 1 && !listed) {
        listed = true;
        hint(false);
        emit({ t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId, snapId: 'fixture', part: 0, rows: [{
          ...identity, name: title, workStatus: 'idle', cliHost: 'claude', operable: true,
          workspaceId: 'ds', workspaceName: 'sent-tech-design-system',
        }] });
        emit({ t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId, snapId: 'fixture', partCount: 1, totalRows: 1, truncatedRows: 0 });
      } else if (request.t === 'term.open') {
        emit({
          ...identity, t: 'term.opened', ch, status: 'live', latestSeq: 0, gap: false, modePrefix: '',
          controllerEpoch: epoch, holderKind: 'none', size: { cols: 80, rows: 24 }, chatViewRef: 'v'.repeat(32),
        });
      } else if (request.t === 'term.ctl' && request.action === 'acquire') {
        acquires.push(request);
        hint(true);
        emit({ ...identity, t: 'term.ctl.state', ch, state: 'granted', epoch: ++epoch });
      }
    });
  });
  await page.reload();
  return { acquires, posted, answered };
}

for (const theme of ['light', 'dark'] as const) {
  test(`signed-in phone chat sends with one passkey in French, ${theme}`, async t => {
    const { page } = await liveBrowser(t, {}, 'fr', theme, { ...PHONE, viewport: { width: 390, height: 844 } });
    const popups: Page[] = [];
    page.on('popup', popup => popups.push(popup));
    const { acquires, posted } = await projection(page);
    const takeShot = async (state: string) => {
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: `/shots/phone-${state}-fr-${theme}.png`, animations: 'disabled' });
    };
    await page.getByRole('button', { name: new RegExp('^' + title + ' · ') }).waitFor();
    await takeShot('sessions');
    await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^' + title + ' · ') })).tap();
    const conversation = page.locator('#conversation');
    await conversation.getByText('La reprise garde le curseur du terminal. J’ai ajouté un test qui coupe le broker et vérifie que la sortie reprend au bon endroit.', { exact: true }).waitFor();
    assert.equal(await page.locator('#terminal-panel').isVisible(), false, 'the conversation opens first');
    assert.equal(await page.getByRole('button', { name: fr('control.take'), exact: true }).isVisible(), false);
    assert.doesNotMatch(await conversation.innerText(), /Lecture seule|S’il y a des messages avant/);
    const input = conversation.getByRole('textbox');
    const send = conversation.getByRole('button', { name: fr('chat.send'), exact: true });
    await input.fill('Vérifie aussi la navigation par tabulation.');
    assert.equal(await send.isEnabled(), true);
    assert.deepEqual(acquires, []);
    await takeShot('conversation');

    // Change only the visual viewport, as in a browser that overlays its keyboard.
    await page.evaluate(() => {
      const visible = window.visualViewport!;
      Object.defineProperty(visible, 'height', { configurable: true, value: 430 });
      Object.defineProperty(visible, 'offsetTop', { configurable: true, value: 30 });
      visible.dispatchEvent(new Event('resize'));
    });
    const bounds = (await send.boundingBox())!;
    assert.ok(bounds.y + bounds.height <= 460 && bounds.y >= 30, JSON.stringify(bounds));
    await send.tap({ position: { x: 1, y: 43 } });
    await conversation.getByRole('log').getByText(fr('chat.received'), { exact: true }).waitFor();
    assert.deepEqual(posted, [{ content: 'Vérifie aussi la navigation par tabulation.', epoch: '1' }]);
    assert.deepEqual(acquires.map(({ action, acquireChallengeId }) => [action, acquireChallengeId]), [['acquire', undefined]]);
    assert.equal(popups.length, 0);
    await page.evaluate(() => {
      const visible = window.visualViewport!;
      Reflect.deleteProperty(visible, 'height');
      Reflect.deleteProperty(visible, 'offsetTop');
      visible.dispatchEvent(new Event('resize'));
    });

    const stop = page.getByRole('button', { name: fr('stop.remote'), exact: true });
    assert.equal(await stop.count(), 0);
    await page.getByRole('button', { name: 'Menu', exact: true }).tap();
    const account = page.getByRole('button', { name: fr('account.menu'), exact: true });
    assert.equal(await account.locator('.initials').innerText(), 'CM');
    await account.tap();
    assert.equal(await stop.count(), 0);
    await account.tap();
    assert.equal(await page.getByRole('button', { name: fr('account.signOut'), exact: true }).isVisible(), true);
    await takeShot('account');
    await stop.tap();
    assert.equal(await page.getByRole('button', { name: fr('confirmation.confirm'), exact: true }).isVisible(), true);
  });
}

test('a permission card uses the same signed-in control without opening a popup', async t => {
  const { page } = await liveBrowser(t, {}, 'fr', 'light', PHONE);
  let popups = 0;
  page.on('popup', () => { popups++; });
  const { acquires, answered } = await projection(page, false, true);
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^' + title + ' · ') })).tap();
  const choice = page.locator('#conversation').getByRole('button', { name: words('fr').allow + ': Write', exact: true });
  await choice.waitFor();
  // The card ignores taps while it is still new under the finger.
  await page.waitForTimeout(1000);
  await choice.tap();
  await page.locator('#conversation').getByText(fr('chat.answer.applied'), { exact: true }).waitFor();
  assert.deepEqual(answered, [{ decision: 'allow-once', argsDigest: 'a'.repeat(64), epoch: '1' }]);
  assert.equal(acquires.length, 1);
  assert.equal(popups, 0);
});

test('a phone with no messages shows one centered state above the composer', async t => {
  const { page } = await liveBrowser(t, {}, 'fr', 'dark', { ...PHONE, viewport: { width: 390, height: 844 } });
  await projection(page, true);
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^' + title + ' · ') })).tap();
  const conversation = page.locator('#conversation');
  const status = conversation.getByText(fr('chat.feed.live'), { exact: true });
  await status.waitFor();
  const [banner, body] = [(await status.boundingBox())!, (await conversation.boundingBox())!];
  assert.ok(banner.height > body.height / 2);
  assert.equal(await conversation.locator('p[role=status]').filter({ visible: true }).count(), 1);
  await page.screenshot({ path: '/shots/phone-empty-fr-dark.png', animations: 'disabled' });
});
