#!/usr/bin/env node
// A real Chromium against the candidate image through
// the tier edge, with the identity provider on its own origin.
//   sign-in, enrollment, signed-in control, refusal, independent tabs, lease
//   duration, and the separate passkey ceremony that can lift a stop.
// A draft stays local until an explicit submission. Reopening only observes.
//
// Started by scripts/candidate-gate.sh. One PASS line per ceremony; a failure
// prints the page console and the gate events and exits nonzero.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalBytes } from '../../src/server/jcs-wire.ts';
import { chromium, request } from 'playwright';
import { checkLogin } from './login-check.mjs';

const control = 'http://127.0.0.1:7443/';
const artifacts = join(process.env.REMOTE_JOB_RUN_DIR, 'gate');
const shells = {
  main: { sid: 'gate-shell', name: 'Gate shell', workspace: 'Gate Workspace' },
  grant: { sid: 'gate-grant-shell', name: 'Gate shell', workspace: 'Grant Workspace' },
};

// The recovery challenge and the passkey proof both live 300 s.
const ttlMs = 300_000;
const ttlWaitMs = ttlMs + 120_000;

async function gate(body) {
  const response = await fetch(control, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  return response.json();
}
const eventsOf = async (type, sid) => (await gate()).events.filter((event) => event.t === type && (sid === undefined || event.sid === sid));

async function untilGateReady() {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const state = await gate().catch(() => undefined);
    if (state?.workstationLive) return state.tier;
    if (Date.now() > deadline) throw new Error('the workstation never reached the candidate');
    await sleep(500);
  }
}

const { remote, issuer } = await untilGateReady();
const origin = `https://${remote}`;
const issuerOrigin = `https://${issuer}`;
assert.notEqual(origin, issuerOrigin);

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------

const workspaceHeading = (page, shell) => page.getByRole('button', { name: shell.workspace, exact: true });
const workspaceSessions = (page, shell) => workspaceHeading(page, shell).locator('xpath=ancestor::li[1]').getByRole('list');
const sessionRow = (page, shell) => workspaceSessions(page, shell).getByRole('button', { name: new RegExp('^' + shell.name + ' · ') });

const field = '#conversation textarea';
const sendButton = page => page.getByRole('button', { name: 'Send message', exact: true });
const count = async (type, shell) => (await eventsOf(type, shell.sid)).length;
const acquisitions = async shell => (await eventsOf('term-ctl', shell.sid)).filter(event => event.action === 'acquire').length;

async function observe(page, shell) {
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const before = await acquisitions(shell);
  await sessionRow(page, shell).click();
  await page.getByRole('log').getByText('Ready to receive messages.').waitFor();
  assert.equal(await page.locator(field).count(), 1);
  assert.equal(await page.locator('.xterm').count(), 0);
  assert.equal((await eventsOf('term-open', shell.sid)).at(-1).mode, 'observe');
  await assertDraftLocal(page, shell);
  assert.equal(await acquisitions(shell), before);
}

async function assertDraftLocal(page, shell) {
  const before = await count('term-in', shell);
  await page.locator(field).fill('echo MUST-NOT-ARRIVE');
  await page.locator(field).press('Shift+Enter');
  await sleep(200);
  assert.equal(await count('term-in', shell), before);
  await page.locator(field).fill('');
}

async function release(page, shell) {
  const closed = await count('term-close', shell);
  const other = shell === shells.main ? shells.grant : shells.main;
  await sessionRow(page, other).click();
  await sessionRow(page, other).and(page.locator('[aria-current=true]')).waitFor();
  await page.getByRole('log').getByText('Ready to receive messages.').waitFor();
  assert.ok(await count('term-close', shell) > closed);
  await assertDraftLocal(page, other);
}

async function confirmPasskey(popup) {
  const closed = popup.waitForEvent('close', { timeout: 20_000 });
  await popup.getByRole('button', { name: 'Sign in with passkey' }).click();
  await closed;
}

const channels = (color) => color.match(/[\d.]+/gu).slice(0, 3).map(Number);
/** The WCAG contrast ratio of two computed colours. */
function contrast(...colors) {
  const [light, dark] = colors.map((color) => {
    const [r, g, b] = channels(color).map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }).sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** The real shell evaluated the expression. Its result is visible in the conversation. */
async function submit(page, shell, label, acquire, keyboard = false) {
  const before = await acquisitions(shell);
  const writes = await count('term-in', shell);
  const input = page.locator(field);
  await input.fill('echo ' + label + '-$((40+2))');
  if (keyboard) await input.press('Enter');
  else await sendButton(page).click();
  const result = page.getByRole('log').getByText(label + '-42', { exact: true });
  await result.waitFor();
  assert.equal(await acquisitions(shell), before + Number(acquire));
  assert.equal(await count('term-in', shell), writes + 2, 'one command and its return');
  assert.equal(await input.inputValue(), '');
  const colors = await result.evaluate(node => {
    const box = node.getBoundingClientRect();
    const log = node.closest('[role=log]').getBoundingClientRect();
    let background;
    for (let el = node; el; el = el.parentElement) {
      const color = getComputedStyle(el).backgroundColor;
      if (color !== 'rgba(0, 0, 0, 0)') { background = color; break; }
    }
    return { text: getComputedStyle(node).color, background, visible: box.top >= log.top && box.bottom <= log.bottom };
  });
  assert.ok(colors.visible && contrast(colors.text, colors.background) >= 4.5);
}

// ---------------------------------------------------------------------------
// Ceremonies
// ---------------------------------------------------------------------------

async function enroll(page) {
  const tier = JSON.parse(readFileSync(join(artifacts, 'tier.json'), 'utf8'));
  const cli = await request.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
  try {
    const key = generateKeyPairSync('ed25519');
    const signed = async (step, fields) => {
      const sig = sign(null, canonicalBytes({ action: 'enrol.ceremony-' + step, ...fields }), key.privateKey);
      const reply = await cli.post('/enrolment/v1/ceremony/' + step, {
        data: { ...fields, sig: sig.toString('base64') },
      });
      assert.equal(reply.status(), 200);
      return reply.json();
    };
    const name = 'h2a-workstation';
    const challenge = await signed('open', {
      meshId: tier.meshId, tenantId: tier.tenantId, userId: tier.ownerUserId, nodeId: 'second-workstation',
      publicKey: key.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
      deviceName: name, endpoint: 'wss://' + remote + '/trunk/v1',
      clientMeta: { clientVersion: '1.0', platform: process.platform, arch: process.arch },
      workspaceScope: 'personal', usages: ['sessions.observe', 'sessions.operate'], instances: [],
    });
    const { ceremonyRef, pollNonce, code, fingerprint, approvalUrl } = challenge;
    assert.equal(approvalUrl, origin + '/enrolment/approve?ceremonyRef=' + ceremonyRef);
    await page.goto(approvalUrl);
    await page.locator('#workstation-code').fill(code);
    await page.getByRole('button', { name: 'Review request' }).click();
    await page.getByText(fingerprint, { exact: true }).waitFor();
    assert.deepEqual(await page.locator('dd').allTextContents(), [name, origin, fingerprint, 'View and control']);
    const opened = page.context().waitForEvent('page', { timeout: 15000 });
    await page.getByRole('button', { name: 'Confirm' }).click();
    const popup = await opened;
    await popup.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ timeout: 30_000 });
    assert.equal(new URL(popup.url()).origin, issuerOrigin);
    await confirmPasskey(popup);
    await page.getByText('Workstation enrolled.', { exact: true }).waitFor();
    assert.equal((await signed('poll', { ceremonyRef, pollNonce })).status, 'enrolled');
  } finally {
    await cli.dispose();
  }
}

async function signIn(page) {
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ timeout: 30_000 });
  assert.equal(new URL(page.url()).origin, issuerOrigin, 'sign-in happens on the provider origin');
  await checkLogin(browser, page.url(), artifacts);
  await page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await sessionRow(page, shells.main).waitFor({ timeout: 30_000 });
  assert.equal(page.url(), `${origin}/`);
  assert.equal(await page.locator('.st-appShell--workspace').count(), 1);
  assert.equal(await page.locator('.remote-signin, .remote-cta').count(), 0);
  // The workstation sends workspace IDs. The labels from cm_identity distinguish the same-named rows.
  for (const shell of Object.values(shells)) {
    assert.equal(await workspaceHeading(page, shell).isVisible(), true, `${shell.workspace} is visible`);
    assert.equal(await sessionRow(page, shell).isVisible(), true, `${shell.name} is listed under ${shell.workspace}`);
  }
  const sameNamedRows = page.getByRole('button', { name: new RegExp('^' + shells.main.name + ' · ') });
  assert.equal(await sameNamedRows.count(), 2);
  // Unknown tools carry no approved symbol and cannot contribute a label.
  const row = sessionRow(page, shells.main);
  const other = sessionRow(page, shells.grant);
  await gate({ workspace: 'ws-gate' });
  await other.waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal(await sameNamedRows.count(), 1);
  assert.equal(await row.getByText(shells.main.name, { exact: true }).isVisible(), true);
  assert.equal(await row.getAttribute('data-tool'), null);
  assert.doesNotMatch(await row.innerText(), /gate-host/);
  // The state is one sign: it is on screen, and its name is the first thing that a screen reader says after the one of the row.
  // Nobody has read the state of this session yet: it is open, and the page says no more.
  assert.equal(await row.getByRole('img', { name: 'session open', exact: true }).isVisible(), true, 'the only row shows the sign named session open');
  assert.equal(await row.and(page.getByRole('button', { description: /^session open\b/ })).count(), 1, 'the only row says that it is open');
  assert.equal(await row.getByText(shells.main.workspace, { exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: shells.main.workspace, exact: true }).count(), 1);
  await page.screenshot({ path: join(artifacts, 'one-workspace.png') });
  await gate({});
  await other.waitFor({ timeout: 5_000 });
  const font = await page.evaluate(async () => {
    const faces = await document.fonts.load('16px Inter');
    return { loaded: faces.length, family: getComputedStyle(document.body).fontFamily };
  });
  assert.ok(font.loaded > 0, 'the browser loaded the self-hosted Inter font');
  assert.match(font.family, /^Inter,/);

  // The first desktop width must fit every action, even with the longer French labels.
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 769, height: 844 });
  const speak = async (language) => {
    await page.locator('header [aria-controls="language-choices"]').click();
    await page.locator('#language-choices').getByText(language, { exact: true }).click();
  };
  await speak('Français');
  assert.ok(await page.locator('header.st-appHeader').evaluate((header) =>
    header.scrollWidth <= header.clientWidth &&
    header.querySelector('.st-appHeader__logo').getBoundingClientRect().right <=
      header.querySelector('.st-appHeader__actions').getBoundingClientRect().left));
  await page.getByRole('button', { name: 'Compte', exact: true }).click();
  await page.getByRole('button', { name: 'Couper Remote', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Se déconnecter', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await speak('English');
  await page.setViewportSize(viewport);
}

async function success(page) {
  const popups = [];
  const opened = (popup) => popups.push(popup);
  page.on('popup', opened);
  const [bootstrap] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname ===
      '/api/v1/chat/sessions/' + encodeURIComponent(shells.main.sid) + '/bootstrap'),
    observe(page, shells.main),
  ]);
  assert.equal(bootstrap.status(), 200, 'chat bootstrap must reach the authenticated API through the edge');
  assert.equal(bootstrap.headers()['sentropic-chat-protocol'], '1');
  const viewport = page.viewportSize();
  const composer = await page.locator(field).elementHandle();
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    // The Chromium resize event and ResizeObserver run after setViewportSize resolves.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.equal(await page.locator('st-chat-code-workspace').count(), 1);
    assert.equal(await page.locator('main#main-panel').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  const draft = page.locator(field);
  await draft.fill('unsent local text');
  await page.getByRole('button', { name: 'Portfolios and conversations', exact: true }).click();
  await sessionRow(page, shells.main).waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await composer.evaluate(node => node === document.querySelector('#conversation textarea')));
  assert.equal(await draft.inputValue(), 'unsent local text');
  await page.setViewportSize(viewport);
  await submit(page, shells.main, 'RC3-PROMPT', true);
  await submit(page, shells.main, 'RC3-KEYS', false, true);
  // Shell colours are transport data. Conversation text must contain no control sequences.
  await draft.fill(String.raw`printf '\033[38;2;255;170;80mTRUE-%s\033[0m \033[32mGREEN-%s\033[0m\n' $((40+2)) $((40+2))`);
  await sendButton(page).click();
  await page.getByRole('log').getByText('TRUE-42 GREEN-42', { exact: true }).waitFor();
  assert.doesNotMatch(await page.getByRole('log').innerText(), /\x1b/);
  page.off('popup', opened);
  assert.deepEqual(popups, [], 'the signed-in owner needs no second passkey');
  await page.screenshot({ path: join(artifacts, 'conversation.png'), fullPage: true });
  assert.deepEqual(policyRefusals(), [], 'the restrictive content security policy refuses nothing the page needs');

  await release(page, shells.main);
}

async function refusal(page) {
  await gate({ refuse: true });
  await observe(page, shells.main);
  const before = await count('term-in', shells.main);
  const draft = page.locator(field);
  await draft.fill('echo MUST-NOT-ARRIVE');
  await sendButton(page).click();
  await page.getByText('Your text was not sent. It is still in the field.').waitFor();
  assert.equal((await eventsOf('term-ctl', shells.main.sid)).at(-1).refused, true);
  await gate({ refuse: false });
  assert.equal(await draft.inputValue(), 'echo MUST-NOT-ARRIVE');
  assert.equal(await count('term-in', shells.main), before);
  await release(page, shells.main);
}

async function concurrentTabs(first, second) {
  await observe(first, shells.main);
  await observe(second, shells.grant);
  await submit(second, shells.grant, 'SECOND', true);
  await assertDraftLocal(first, shells.main);
  await submit(first, shells.main, 'FIRST', true);
  await release(first, shells.main);
  await submit(second, shells.grant, 'INDEPENDENT', false);
  await release(second, shells.grant);

  // Both tabs now observe main. A refusal must leave the first lease intact.
  await observe(first, shells.main);
  await submit(first, shells.main, 'HOLDER', true);
  const writes = await count('term-in', shells.main);
  const before = await acquisitions(shells.main);
  const draft = second.locator(field);
  await draft.fill('echo NEXT-$((40+2))');
  await sendButton(second).click();
  const held = second.getByText('Another connection holds control. Try again in a moment.', { exact: true });
  await held.waitFor();
  assert.equal(await draft.inputValue(), 'echo NEXT-$((40+2))');
  assert.equal(await count('term-in', shells.main), writes);
  assert.equal(await acquisitions(shells.main), before, 'the broker refused before the workstation');
  await submit(first, shells.main, 'STILL-HOLDER', false);
  await release(first, shells.main);
  assert.equal(await draft.inputValue(), 'echo NEXT-$((40+2))');
  await submit(second, shells.main, 'NEXT', true);
  assert.equal(await held.isVisible(), false);
  await release(second, shells.main);
}

const latch = (page) => page.locator('.remote-latch-banner');
async function recover(page, action = 'Reopen with my passkey') {
  const opened = page.waitForEvent('popup', { timeout: 15_000 });
  await page.getByRole('button', { name: action, exact: true }).click();
  const popup = await opened;
  watch(popup, 'recovery');
  await popup.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ timeout: 30_000 });
  assert.equal(new URL(popup.url()).origin, issuerOrigin);
  return popup;
}

async function assertStopped(page, before) {
  await latch(page).getByText(/You stopped everything/).waitFor();
  assert.equal(await page.locator('#conversation textarea:enabled, #conversation .compose button:enabled').count(), 0);
  assert.deepEqual((await gate()).events.filter(({ t }) => t === 'term-in' || t === 'term-ctl'), before);
}

async function cancellation(page) {
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Disconnect Remote', exact: true }).click();
  // Stopping retires the current link. Only its replacement can carry a recovery challenge.
  const replacement = page.waitForEvent('websocket', { timeout: 15_000 }).then(socket => socket.waitForEvent('framereceived'));
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  const before = (await gate()).events.filter(({ t }) => t === 'term-in' || t === 'term-ctl');
  await assertStopped(page, before);
  await replacement;
  const popup = await recover(page);
  await popup.close();
  await page.getByRole('button', { name: 'Start again', exact: true }).waitFor();
  await assertStopped(page, before);
}

async function challengeExpiry(first, second) {
  const before = (await gate()).events.filter(({ t }) => t === 'term-in' || t === 'term-ctl');
  await second.goto(origin);
  await assertStopped(second, before);
  const replaced = await recover(first, 'Start again');
  const pending = second.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/reactivate' && response.status() === 202);
  const active = await recover(second);
  const challenge = (await pending).request().postDataJSON();
  const expiresAfter = Date.now() + ttlMs + 1_000;
  const callback = replaced.waitForResponse(response => new URL(response.url()).pathname === '/auth/callback');
  await replaced.getByRole('button', { name: 'Sign in with passkey' }).click();
  assert.equal((await callback).status(), 400, 'a superseded passkey cannot lift the stop');
  assert.equal(replaced.isClosed(), false, 'a refusal never closes as a done page does');
  await replaced.close();
  await assertStopped(first, before);
  // Leave the surviving confirmation unused until it expires.
  await second.getByText(/confirmation (timed out|has expired)|confirmation pass expired|The site changed during the check/i)
    .waitFor({ timeout: ttlWaitMs });
  if (!active.isClosed()) await active.close();
  await sleep(Math.max(0, expiresAfter - Date.now()));
  const expired = await second.request.post(origin + '/api/v1/reactivate', { headers: { origin }, data: challenge });
  assert.equal(expired.status(), 409);
  assert.equal((await expired.json()).code, 'refused-state-changed');
  await assertStopped(second, before);
}

let grantedAt;
async function grantInstall(page) {
  await observe(page, shells.grant);
  await submit(page, shells.grant, 'GRANT', true);
  grantedAt = Date.now();
}

// A grant outlives its proof. Switching shares releases it, returning only observes.
async function controlLasts(page) {
  await sleep(ttlMs + 10_000 - (Date.now() - grantedAt));
  await submit(page, shells.grant, 'LASTS', false);
  console.log(`still in control ${Math.round((Date.now() - grantedAt) / 1000)} s after the passkey`);
  let popups = 0;
  page.on('popup', () => { popups++; });
  for (const label of ['AGAIN', 'ONE-TAP']) {
    await release(page, shells.grant);
    await observe(page, shells.grant);
    await submit(page, shells.grant, label, true, label === 'AGAIN');
  }
  assert.equal(popups, 0, 'taking control back asks for no passkey');
  await release(page, shells.grant);
}

async function phoneCheck(page) {
  let connection, node;
  const listen = socket => {
    if (!socket.url().endsWith('/ws/v1')) return;
    socket.on('framereceived', ({ payload }) => {
      const frame = JSON.parse(String(payload));
      if (frame.t === 'conn.state' && frame.mode === 'full') connection = frame.phone;
      if (frame.t === 'cat.snapshot.end') node = frame.nodeId;
    });
  };
  page.on('websocket', listen);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sessionRow(page, shells.main).waitFor();
    assert.match(connection ?? '', /^conn_[\w-]{21}[AQgw]$/);
    assert.match(node ?? '', /^[a-f0-9]{32}$/);
    const answer = await page.evaluate(async ({ connection, node }) => {
      const response = await fetch('/api/v1/phone', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Remote-Connection': connection, 'X-Remote-Node': node },
        body: JSON.stringify({ op: 'check', args: {} }) });
      return { status: response.status, protocol: response.headers.get('Sentropic-Phone'),
        cache: response.headers.get('Cache-Control'), body: await response.json() };
    }, { connection, node });
    assert.deepEqual(answer, { status: 200, protocol: '1', cache: 'no-store', body: { value: { allowed: false } } });
  } finally { page.off('websocket', listen); }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const consoleLog = [];
const policyRefusals = () => [...new Set(consoleLog.filter((line) => /content security policy/iu.test(line)))];
const watch = (page, label) => {
  page.on('console', (message) => { consoleLog.push(`${label} ${message.type()}: ${message.text()}`); });
  page.on('pageerror', (error) => { consoleLog.push(`${label} pageerror: ${error.message}`); });
  page.on('response', (response) => {
    if (response.status() >= 400) consoleLog.push(`${label} http ${response.status()} ${response.request().method()} ${response.url().split('?', 1)[0]}`);
  });
};

async function run(name, page, ceremony) {
  try {
    await ceremony(page);
    console.log(`PASS ${name}`);
  } catch (error) {
    await page.screenshot({ path: join(artifacts, `fail-${name}.png`), fullPage: true }).catch(() => {});
    throw new Error(`FAIL ${name}: ${error.message}`, { cause: error });
  }
}

const browser = await chromium.launch({ chromiumSandbox: false, args: ['--disable-dev-shm-usage'] });
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const [page, second] = [await context.newPage(), await context.newPage()];
  watch(page, 'page');
  watch(second, 'second');
  await run('sign-in', page, signIn);
  await run('phone-check', page, phoneCheck);
  await run('enrollment', second, enroll);
  await run('success', page, success);
  await run('refusal', page, refusal);
  await run('concurrent-tabs', page, (first) => concurrentTabs(first, second));
  await run('grant-install', second, grantInstall);
  await run('control-lasts', second, controlLasts);
  await run('cancellation', page, cancellation);
  await run('challenge-expiry', page, (first) => challengeExpiry(first, second));
  assert.equal((await eventsOf('issuer-saw-cookie')).length, 0, 'no Remote cookie reaches the identity provider');
  assert.equal((await eventsOf('issuer-refused')).length, 0);
  assert.deepEqual(policyRefusals(), []);
} catch (error) {
  console.error(error.message);
  console.error(`--- browser console (distinct, last 40)\n${[...new Set(consoleLog)].slice(-40).join('\n')}`);
  console.error(`--- gate events (last 25)\n${(await gate()).events.slice(-25).map((event) => JSON.stringify(event)).join('\n')}`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
