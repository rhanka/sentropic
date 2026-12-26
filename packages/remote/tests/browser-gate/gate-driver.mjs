#!/usr/bin/env node
// RC3 browser gate driver: a real Chromium against the candidate image through
// the tier edge, with the identity provider on its own origin.
//   sign-in, success (plus a visible terminal), refusal, cancellation, two tabs at once, then
//   challenge expiry and control outliving its passkey proof, waited for together on two pages.
// Every ceremony that ends without control, and every release, must leave the keys disabled:
// the field stays open, and nothing typed may reach the workstation before control is taken.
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

// Verified UI copy (src/ui/i18n/messages.ts).
const copy = {
  prompt: 'Confirm with your passkey to take control',
  pending: 'Checking your passkey…',
  expired: 'Your confirmation expired. Confirm with your passkey to take control',
  timeout: 'Passkey confirmation timed out. Start again.',
  detached: 'Checking your passkey… No window? Start again.',
  granted: 'You have control',
  released: 'Viewing only',
  refused: 'Someone recently used this terminal locally. Try again in a moment.',
  send: 'Send',
  takeSend: 'Take control and send',
};

// The acquire challenge and the passkey proof both live 300 s.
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

const statusOf = (page) => page.locator('#terminal-panel > section p[role="status"]').first();
const workspaceHeading = (page, shell) => page.getByRole('button', { name: shell.workspace, exact: true });
const workspaceSessions = (page, shell) => workspaceHeading(page, shell).locator('..').getByRole('list');
const sessionRow = (page, shell) => workspaceSessions(page, shell).getByRole('button', { name: shell.name, exact: true });

async function waitStatus(page, expected, timeout) {
  const values = [expected].flat();
  await page.waitForFunction(
    (wanted) => wanted.includes(document.querySelector('#terminal-panel > section p[role="status"]')?.textContent),
    values, { timeout, polling: 100 },
  ).catch(async () => {
    throw new Error(`the status is ${JSON.stringify(await statusOf(page).textContent())}, expected ${JSON.stringify(values)}`);
  });
}

async function openTerminal(page, shell) {
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await workspaceSessions(page, shell).getByRole('button', { name: 'Open conversation ' + shell.name, exact: true }).click();
  await waitStatus(page, copy.released, 30_000);
  await assertNoInput(page, shell);
}

async function takeControl(page) {
  const opened = page.waitForEvent('popup', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Take control', exact: true }).click();
  const popup = await opened;
  watch(popup, 'popup');
  // The popup receives the ticket on the Remote origin over the checked-opener
  // handoff, then leaves for the identity provider.
  await popup.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ timeout: 30_000 });
  assert.equal(new URL(popup.url()).origin, issuerOrigin, 'the passkey is confirmed on the provider origin');
  // The prompt stands until the first retry, 2 s in, learns the challenge is pending, or
  // until the provider cuts the popup from this page, which then reads it as closed.
  await waitStatus(page, [copy.prompt, copy.pending, copy.detached], 15_000);
  return popup;
}

async function confirmPasskey(popup) {
  const closed = popup.waitForEvent('close', { timeout: 20_000 });
  await popup.getByRole('button', { name: 'Sign in with passkey' }).click();
  await closed;
}

async function closeTerminal(page) {
  await page.getByRole('button', { name: 'Close terminal', exact: true }).click();
  await page.locator('#terminal-panel > section').waitFor({ state: 'detached', timeout: 15_000 });
}

/** Types into the terminal itself, as a person would: click, then keys. */
async function typeInTerminal(page, line) {
  await page.locator('#terminal-output').click();
  await page.keyboard.type(line);
  await page.keyboard.press('Enter');
}

const field = '.st-chatComposer input';
const sendButton = '.st-chatComposer form button';
const keys = '.st-chatComposer [role="group"] button';

/** In control: the keys work, and the field sends at once. */
async function assertInput(page) {
  await page.waitForFunction(([send, name, all]) => {
    const buttons = [...document.querySelectorAll(all)];
    return buttons.length > 0 && buttons.every((button) => !button.disabled) && document.querySelector(send)?.textContent === name;
  }, [sendButton, copy.send, keys], { timeout: 10_000 });
}

/** Without control the keys are disabled, the field says that it takes control first, and writing reaches nobody. */
async function assertNoInput(page, shell) {
  const disabled = await page.locator(keys).evaluateAll((nodes) => nodes.map((node) => node.disabled));
  assert.ok(disabled.length > 0 && disabled.every(Boolean), 'the keys are disabled');
  assert.equal(await page.locator(sendButton).textContent(), copy.takeSend);
  assert.equal(await page.locator('#terminal-output textarea').evaluate((node) => node.readOnly), true, 'the terminal keyboard is read-only');
  const before = (await eventsOf('term-in', shell.sid)).length;
  await page.locator(field).fill('echo MUST-NOT-ARRIVE');
  await typeInTerminal(page, 'echo MUST-NOT-ARRIVE');
  await sleep(1_000);
  assert.equal((await eventsOf('term-in', shell.sid)).length, before, 'nothing written without control reaches the workstation');
  await page.locator(field).fill('');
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

/** The output is on screen: laid out, inside the terminal, fixed-pitch and readable. */
async function assertVisibleOutput(page, marker, color) {
  await page.waitForFunction(
    (text) => [...document.querySelectorAll('#terminal-output .xterm-rows > div')].some((row) => row.textContent.includes(text)),
    marker, { timeout: 30_000, polling: 200 },
  ).catch(() => { throw new Error(`${marker} never reached the terminal screen`); });
  const layout = await page.evaluate((text) => {
    const box = (node) => { const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height }; };
    const rows = [...document.querySelectorAll('#terminal-output .xterm-rows > div')];
    const row = rows.findLast((candidate) => candidate.textContent.includes(text));
    const span = [...row.querySelectorAll('span')].find((candidate) => candidate.textContent.includes(text)) ?? row;
    return {
      screen: box(document.querySelector('#terminal-output')), row: box(row), text: box(span),
      lastRow: box(rows.at(-1)),
      tops: new Set(rows.map((candidate) => Math.round(candidate.getBoundingClientRect().y))).size, rows: rows.length,
      color: getComputedStyle(span).color, family: getComputedStyle(span).fontFamily, space: getComputedStyle(span).whiteSpace,
      background: getComputedStyle(document.querySelector('#terminal-output .xterm-scrollable-element')).backgroundColor,
      panel: getComputedStyle(document.querySelector('#terminal-output')).backgroundColor,
      foreground: getComputedStyle(document.querySelector('#terminal-output')).color,
      mono: getComputedStyle(document.documentElement).getPropertyValue('--st-font-mono').trim(),
    };
  }, marker);
  console.log(`terminal layout ${JSON.stringify(layout)}`);
  assert.ok(layout.screen.width > 200 && layout.screen.height > 100, 'the terminal has a size');
  assert.ok(layout.text.width > 0 && layout.row.height >= 10, 'the output row has a size');
  assert.equal(layout.tops, layout.rows, 'the rows do not overlap');
  assert.ok(layout.row.y >= layout.screen.y && layout.row.y + layout.row.height <= layout.screen.y + layout.screen.height + 1, 'the output is inside the terminal');
  assert.ok(contrast(layout.color, layout.background) >= 4.5, `the text is readable: ${layout.color} on ${layout.background}`);
  assert.ok(layout.lastRow.y + layout.lastRow.height <= layout.screen.y + layout.screen.height + 1, 'the bottom row fits');
  assert.equal(layout.background, layout.panel, 'xterm matches the inverse panel');
  assert.ok(channels(layout.foreground).every((value, i) => value > channels(layout.panel)[i]), 'light terminal text on dark');
  assert.equal(layout.family.replace(/["' ]/gu, ''), layout.mono.replace(/["' ]/gu, ''));
  assert.match(layout.family, /mono|courier/iu, 'the terminal font is fixed-pitch');
  assert.match(layout.space, /pre/u, 'the terminal keeps its spaces');
  if (color) assert.deepEqual(channels(layout.color), color, `${marker} keeps its colour`);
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
    await page.getByRole('button', { name: 'Approve with passkey' }).click();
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
  const sameNamedRows = page.getByRole('button', { name: shells.main.name, exact: true });
  assert.equal(await sameNamedRows.count(), 2);
  // With one workspace alone, the row still shows its session, the state and the tool; a name that tells nothing apart stays out.
  const row = sessionRow(page, shells.main);
  const other = sessionRow(page, shells.grant);
  await gate({ workspace: 'ws-gate' });
  await other.waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal(await sameNamedRows.count(), 1);
  for (const text of [shells.main.name, 'gate-host']) {
    assert.equal(await row.getByText(text, { exact: true }).isVisible(), true, `the only row shows ${text}`);
  }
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
  await page.getByText('Tout arrêter', { exact: true }).waitFor();
  assert.ok(await page.locator('header.st-appChrome').evaluate((header) =>
    header.scrollWidth <= header.clientWidth &&
    header.querySelector('.st-appChrome__brand').getBoundingClientRect().right <=
      header.querySelector('.st-appHeader__actions').getBoundingClientRect().left));
  await page.getByRole('button', { name: 'Compte', exact: true }).click();
  await page.getByRole('button', { name: 'Se déconnecter', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await speak('English');
  await page.setViewportSize(viewport);
}

async function acquire(page, shell) {
  await openTerminal(page, shell);
  await confirmPasskey(await takeControl(page));
  await waitStatus(page, copy.granted, 20_000);
  await assertInput(page);
}

async function success(page) {
  const [bootstrap] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname ===
      '/api/v1/chat/sessions/' + encodeURIComponent(shells.main.sid) + '/bootstrap'),
    acquire(page, shells.main),
  ]);
  assert.equal(bootstrap.status(), 200, 'chat bootstrap must reach the authenticated API through the edge');
  assert.equal(bootstrap.headers()['sentropic-chat-protocol'], '1');
  const viewport = page.viewportSize();
  const terminal = await page.locator('#terminal-panel').elementHandle();
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    // The Chromium resize event and ResizeObserver run after setViewportSize resolves.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.equal(await page.locator('st-chat-code-workspace').count(), 1);
    assert.equal(await page.locator('main#main-panel').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  await page.getByRole('button', { name: 'Conversation', exact: true }).click();
  const draft = page.locator('st-chat-composer textarea');
  await draft.fill('unsent local text');
  await page.getByRole('button', { name: 'Back to the sessions', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  assert.ok(await terminal.evaluate(node => node === document.getElementById('terminal-panel')));
  await page.getByRole('button', { name: 'Conversation', exact: true }).click();
  assert.equal(await draft.inputValue(), 'unsent local text');
  await draft.fill('');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await page.setViewportSize(viewport);
  await assertInput(page);
  const input = page.locator(field);
  await input.fill('echo RC3-PROMPT-$((40+2))');
  await input.press('Enter');
  await assertVisibleOutput(page, 'RC3-PROMPT-42');
  await typeInTerminal(page, 'echo RC3-KEYS-$((40+2))');
  await assertVisibleOutput(page, 'RC3-KEYS-42');
  // Agent CLIs draw in 24-bit and palette colours.
  await typeInTerminal(page, String.raw`printf '\033[38;2;255;170;80mTRUE-%s\033[0m \033[32mGREEN-%s\033[0m\n' $((40+2)) $((40+2))`);
  await assertVisibleOutput(page, 'TRUE-42', [255, 170, 80]);
  await assertVisibleOutput(page, 'GREEN-42', [78, 154, 6]);
  await page.screenshot({ path: join(artifacts, 'terminal.png'), fullPage: true });
  assert.deepEqual(policyRefusals(), [], 'the restrictive content security policy refuses nothing the page needs');

  await page.getByRole('button', { name: 'Release control', exact: true }).click();
  await waitStatus(page, copy.released, 15_000);
  await assertNoInput(page, shells.main);
  await closeTerminal(page);
  assert.ok((await eventsOf('term-close', shells.main.sid)).length > 0, 'the workstation saw the terminal close');
}

async function refusal(page) {
  await gate({ refuse: true });
  await openTerminal(page, shells.main);
  // The proof itself succeeds; the workstation refuses the acquire afterwards.
  await confirmPasskey(await takeControl(page));
  await waitStatus(page, copy.refused, 30_000);
  assert.equal((await eventsOf('term-ctl', shells.main.sid)).at(-1).refused, true);
  await assertNoInput(page, shells.main);
  await gate({ refuse: false });
  await closeTerminal(page);
}

async function cancellation(page) {
  await openTerminal(page, shells.main);
  const acquires = (await eventsOf('term-ctl', shells.main.sid)).length;
  const popup = await takeControl(page);
  await popup.close();
  await waitStatus(page, copy.detached, 15_000);
  await assertNoInput(page, shells.main);
  assert.equal((await eventsOf('term-ctl', shells.main.sid)).length, acquires, 'a cancelled ceremony never asks the workstation');
  await closeTerminal(page);
}

// Two tabs confirm at once. One browser holds one ceremony: the later tab replaces
// the earlier one, whose passkey then proves nothing, and which must be able to
// start over while the other tab keeps its control.
async function concurrentTabs(replaced, current) {
  await openTerminal(replaced, shells.main);
  await openTerminal(current, shells.grant);
  const acquires = (await eventsOf('term-ctl', shells.main.sid)).length;
  const popup = await takeControl(replaced);
  await confirmPasskey(await takeControl(current));
  await waitStatus(current, copy.granted, 20_000);

  // The done page of the current tab has just woken this one up for nothing.
  const callback = popup.waitForResponse((response) => new URL(response.url()).pathname === '/auth/callback', { timeout: 20_000 });
  await popup.getByRole('button', { name: 'Sign in with passkey' }).click();
  assert.equal((await callback).status(), 400, 'the replaced ceremony is refused');
  assert.equal(popup.isClosed(), false, 'a refusal never closes as a done page does');
  await assertNoInput(replaced, shells.main);
  await popup.close();
  await waitStatus(replaced, copy.detached, 15_000);
  assert.equal((await eventsOf('term-ctl', shells.main.sid)).length, acquires, 'a refused ceremony never asks the workstation');

  await confirmPasskey(await takeControl(replaced));
  await waitStatus(replaced, copy.granted, 20_000);
  await assertInput(replaced);
  await assertInput(current);
  assert.equal(await statusOf(current).textContent(), copy.granted, 'the recovery leaves the other tab in control');
  await Promise.all([closeTerminal(replaced), closeTerminal(current)]);
}

// The popup stays at the provider until the challenge lapses: the client timer
// or the broker's `step-up-expired` settles first, and control is never granted.
async function challengeExpiry(page) {
  await openTerminal(page, shells.main);
  const acquires = (await eventsOf('term-ctl', shells.main.sid)).length;
  const popup = await takeControl(page);
  const startedAt = Date.now();
  await waitStatus(page, [copy.expired, copy.timeout], ttlWaitMs);
  console.log(`challenge expired after ${Math.round((Date.now() - startedAt) / 1000)} s`);
  if (!popup.isClosed()) await popup.close();
  await sleep(2_000);
  await assertNoInput(page, shells.main);
  assert.equal((await eventsOf('term-ctl', shells.main.sid)).length, acquires, 'an expired challenge never asks the workstation');
  await closeTerminal(page);
}

let grantedAt;
async function grantInstall(page) {
  await acquire(page, shells.grant);
  grantedAt = Date.now();
  const before = (await eventsOf('term-in', shells.grant.sid)).length;
  await typeInTerminal(page, 'echo GRANT-$((40+2))');
  await assertVisibleOutput(page, 'GRANT-42');
  assert.ok((await eventsOf('term-in', shells.grant.sid)).length > before, 'the grant delivers input');
}

// Control outlives the proof that opened it, and comes back in one tap after a release.
async function controlLasts(page) {
  await sleep(ttlMs + 10_000 - (Date.now() - grantedAt));
  assert.equal(await statusOf(page).textContent(), copy.granted);
  await assertInput(page);
  await typeInTerminal(page, 'echo LASTS-$((40+2))');
  await assertVisibleOutput(page, 'LASTS-42');
  console.log(`still in control ${Math.round((Date.now() - grantedAt) / 1000)} s after the passkey`);

  await page.getByRole('button', { name: 'Release control', exact: true }).click();
  await waitStatus(page, copy.released, 15_000);
  await assertNoInput(page, shells.grant);
  let popups = 0;
  page.on('popup', () => { popups++; });
  await page.getByRole('button', { name: 'Take control', exact: true }).click();
  await waitStatus(page, copy.granted, 20_000);
  await typeInTerminal(page, 'echo AGAIN-$((40+2))');
  await assertVisibleOutput(page, 'AGAIN-42');

  await page.getByRole('button', { name: 'Release control', exact: true }).click();
  await waitStatus(page, copy.released, 15_000);
  await page.locator(field).fill('echo ONE-TAP-$((40+2))');
  await page.locator('#terminal-panel').getByRole('button', { name: copy.takeSend, exact: true }).click();
  await assertVisibleOutput(page, 'ONE-TAP-42');
  assert.equal(await page.locator(field).inputValue(), '', 'what left does not stay in the field');
  assert.equal(popups, 0, 'taking control back asks for no passkey');
  await closeTerminal(page);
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
  await run('enrollment', second, enroll);
  await run('success', page, success);
  await run('refusal', page, refusal);
  await run('cancellation', page, cancellation);
  await run('concurrent-tabs', page, (first) => concurrentTabs(first, second));
  // A browser holds one step-up ceremony at a time (one `__Host-…_stepup` cookie):
  // the grant is in place before the next ceremony opens, then both proofs lapse together.
  await run('grant-install', second, grantInstall);
  await Promise.all([run('challenge-expiry', page, challengeExpiry), run('control-lasts', second, controlLasts)]);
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
