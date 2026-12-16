#!/usr/bin/env node
// RC3 browser gate driver. Drives a real Chromium through the four RC3
// ceremonies against the gate server: (1) take control end to end with live
// terminal interaction and clean termination, (2) workstation-side refusal,
// (3) mid-ceremony popup cancellation, (4) acquire-challenge expiry.
//
// Runs inside the Playwright container (NODE_PATH=/usr/lib/node_modules).
// Exit 0 prints one PASS line per ceremony; any failure exits nonzero with
// the ceremony name and a screenshot path.

import { createRequire } from 'node:module';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const origin = 'https://remote.gate.test:8443';
const debugDir = process.env.GATE_DEBUG_DIR ?? '/tmp';

// Verified UI copy (src/ui/step-up/port.ts, src/ui/session-controls/view.ts).
const copy = {
  prompt: 'Confirme avec ta passkey pour prendre le contrôle',
  expired: 'Ta confirmation passkey a expiré. Confirme avec ta passkey pour prendre le contrôle',
  timeout: 'La confirmation passkey a expiré. Réessaie.',
  popupClosed: 'La fenêtre de confirmation a été fermée avant la fin. Réessaie.',
  granted: 'You have control',
  released: 'Viewing only',
  refused: 'Someone recently used this terminal locally',
};

const challengeTtlMs = 300_000;

// ---------------------------------------------------------------------------
// Gate-server control endpoints (self-signed TLS, so the check is insecure).
// ---------------------------------------------------------------------------

function gateRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, origin);
    const payload = body === undefined ? null : JSON.stringify(body);
    const request = https.request(url, {
      method,
      rejectUnauthorized: false,
      headers: payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`gate ${method} ${path}: status ${response.statusCode}: ${text}`));
          return;
        }
        try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    if (payload !== null) request.write(payload);
    request.end();
  });
}

async function untilGateReady() {
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      const ping = await gateRequest('GET', '/gate/ping');
      if (ping.ok && ping.barrierComplete && ping.confirmed && ping.driver) return ping;
    } catch { /* server not listening yet */ }
    if (Date.now() > deadline) throw new Error('gate server never became ready');
    await sleep(500);
  }
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------

async function waitStatus(page, expected, timeoutMs, label) {
  const expectedList = Array.isArray(expected) ? expected : [expected];
  await page.waitForFunction(
    (values) => {
      const nodes = document.querySelectorAll('.remote-terminal p[role="status"]');
      return nodes.length > 0 && values.includes(nodes[0].textContent);
    },
    expectedList,
    { timeout: timeoutMs, polling: 100 },
  ).catch((error) => {
    throw new Error(`status never became ${JSON.stringify(label ?? expected)}: ${error.message}`);
  });
}

async function openTerminal(page) {
  await gotoShell(page);
  await page.getByRole('button', { name: 'Gate shell', exact: true }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Gate shell', exact: true }).click();
  await page.locator('.remote-terminal').waitFor({ timeout: 15_000 });
  await waitStatus(page, copy.released, 30_000, 'terminal live');
}

async function takeControl(page) {
  const popupPromise = page.waitForEvent('popup', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Take control', exact: true }).click();
  const popup = await popupPromise;
  page._gatePopupLog = [];
  popup.on('console', (message) => { page._gatePopupLog.push(`${message.type()}: ${message.text()}`); });
  popup.on('pageerror', (error) => { page._gatePopupLog.push(`pageerror: ${error.message}`); });
  popup.on('response', (response) => {
    if (response.status() >= 400) {
      page._gatePopupLog.push(`http ${response.status()} ${response.request().method()} ${response.url()}`);
    }
  });
  // The popup first loads the blank page, receives the ticket over the
  // checked-opener handoff, then navigates to the issuer authorize page.
  await popup.locator('#gate-approve').waitFor({ timeout: 30_000 });
  await waitStatus(page, copy.prompt, 15_000, 'step-up prompt');
  return popup;
}

async function confirmPasskey(popup) {
  await popup.locator('#gate-approve').click();
  await popup.waitForEvent('close', { timeout: 20_000 });
}

async function closeTerminal(page) {
  await page.getByRole('button', { name: 'Close terminal', exact: true }).click();
  await page.locator('.remote-terminal').waitFor({ state: 'detached', timeout: 15_000 });
}

async function driverOp(body) {
  await gateRequest('POST', '/gate/driver/op', body);
}

async function gateEventsContain(type) {
  const state = await gateRequest('GET', '/gate/events');
  return (state.events ?? []).some((event) => event.t === type);
}

// ---------------------------------------------------------------------------
// Ceremonies
// ---------------------------------------------------------------------------

async function gotoShell(page) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(2_000);
    }
  }
}

async function signIn(page) {
  await gotoShell(page);
  await page.getByRole('link', { name: 'Sign in with Passkey', exact: true }).click();
  // Top-level navigation: /auth/login redirects to the gate issuer authorize page.
  await page.locator('#gate-approve').waitFor({ timeout: 30_000 });
  await page.locator('#gate-approve').click();
  // 303 -> /auth/callback -> 303 -> '/' with the site session cookie.
  await page.getByRole('button', { name: 'Gate shell', exact: true }).waitFor({ timeout: 30_000 });
}

async function ceremonySuccess(page) {
  await openTerminal(page);
  const popup = await takeControl(page);
  await confirmPasskey(popup);
  await waitStatus(page, copy.granted, 20_000, 'control granted');

  // Live interaction: the prompt bar delivers a line to the real bash.
  const input = page.locator('.remote-prompt-input');
  await input.waitFor({ timeout: 10_000 });
  await page.waitForFunction(() => {
    const element = document.querySelector('.remote-prompt-input');
    return element !== null && !element.disabled;
  }, undefined, { timeout: 10_000, polling: 100 });
  await input.fill('echo RC3-GATE-OK');
  await input.press('Enter');
  await page.waitForFunction(() => {
    const screen = document.querySelector('.remote-screen');
    return screen !== null && screen.textContent.includes('RC3-GATE-OK');
  }, undefined, { timeout: 30_000, polling: 200 }).catch((error) => {
    throw new Error(`echo output never reached the terminal screen: ${error.message}`);
  });

  await page.getByRole('button', { name: 'Release control', exact: true }).click();
  await waitStatus(page, copy.released, 15_000, 'control released');
  await closeTerminal(page);
  if (!(await gateEventsContain('term-close'))) throw new Error('gate events missing term-close');
}

async function ceremonyRefusal(page) {
  await driverOp({ refuse: 'refused-recent-human' });
  await openTerminal(page);
  const popup = await takeControl(page);
  // The proof itself succeeds; the workstation refuses the acquire afterwards.
  await confirmPasskey(popup);
  await waitStatus(page, copy.refused, 30_000, 'workstation refusal');
  await driverOp({});
  await closeTerminal(page);
}

async function ceremonyCancellation(page) {
  await openTerminal(page);
  const popup = await takeControl(page);
  await popup.close();
  // The opener detects the closed popup after its 250 ms grace period.
  await waitStatus(page, copy.popupClosed, 15_000, 'popup-closed error');
  await closeTerminal(page);
}

async function ceremonyExpiry(page) {
  await openTerminal(page);
  const popup = await takeControl(page);
  // Leave the popup at the authorize page until the 300 s challenge TTL
  // lapses: either the client challenge-expiry timer settles `timeout` (closing
  // the popup) or the 2 s retry ticker receives `step-up-expired` from the
  // broker first. Either way, control is never granted.
  await waitStatus(page, [copy.expired, copy.timeout], challengeTtlMs + 120_000, 'challenge expired');
  if (!popup.isClosed()) await popup.close();
  await sleep(2_000);
  await closeTerminal(page);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const ceremonies = [
  ['success', ceremonySuccess],
  ['refusal', ceremonyRefusal],
  ['cancellation', ceremonyCancellation],
  ['expiry', ceremonyExpiry],
];

async function main() {
  await untilGateReady();

  const browser = await chromium.launch({
    chromiumSandbox: false,
    args: ['--disable-dev-shm-usage'],
  });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const consoleLog = [];
    page.on('console', (message) => { consoleLog.push(`${message.type()}: ${message.text()}`); });
    page.on('pageerror', (error) => { consoleLog.push(`pageerror: ${error.message}`); });
    page.on('response', (response) => {
      if (response.status() >= 400) {
        consoleLog.push(`http ${response.status()} ${response.request().method()} ${response.url()}`);
      }
    });

    try {
      await signIn(page);
    } catch (error) {
      await page.screenshot({ path: `${debugDir}/gate-fail-sign-in.png`, fullPage: true }).catch(() => {});
      process.stderr.write(`FAIL sign-in: ${error.message}\n`);
      if (consoleLog.length > 0) {
        process.stderr.write(`--- page console (last 40) ---\n${consoleLog.slice(-40).join('\n')}\n`);
      }
      try {
        const state = await gateRequest('GET', '/gate/events');
        const tail = (state.events ?? []).slice(-25).map((event) => JSON.stringify(event)).join('\n');
        process.stderr.write(`--- gate events (last 25) ---\n${tail}\n`);
      } catch { /* server may be down */ }
      process.exitCode = 1;
      return;
    }
    console.log('PASS sign-in (live site login through the gate issuer)');

    for (const [name, run] of ceremonies) {
      try {
        await run(page);
        console.log(`PASS ${name}`);
      } catch (error) {
        const screenshot = `${debugDir}/gate-fail-${name}.png`;
        await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
        process.stderr.write(`FAIL ${name}: ${error.message}\n`);
        if (consoleLog.length > 0) {
          process.stderr.write(`--- page console (last 40) ---\n${consoleLog.slice(-40).join('\n')}\n`);
        }
        if (Array.isArray(page._gatePopupLog) && page._gatePopupLog.length > 0) {
          process.stderr.write(`--- popup console (last 20) ---\n${page._gatePopupLog.slice(-20).join('\n')}\n`);
        }
        try {
          const state = await gateRequest('GET', '/gate/events');
          const tail = (state.events ?? []).slice(-25).map((event) => JSON.stringify(event)).join('\n');
          process.stderr.write(`--- gate events (last 25) ---\n${tail}\n`);
        } catch { /* server may be down */ }
        process.stderr.write(`screenshot: ${screenshot}\n`);
        process.exitCode = 1;
        return;
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

await main();
