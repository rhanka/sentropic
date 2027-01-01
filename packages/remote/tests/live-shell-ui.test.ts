import { flushSync } from '#remote-shell';
import { standalone, mountWithTerminal } from './fixtures/ui/standalone.ts';
import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMemoryBackend, openKeptStore, readPendingSignOut, recordPendingSignOut } from '../../site-header/src/kept.ts';
import { REMOTE_PENDING_SIGNOUT_KEY, createKeptDrafts, remotePersonMark, sessionDigest } from '../src/ui/chat/drafts.ts';
import { ANNOUNCE_MS, mountRemote } from '../src/ui/catalogue/index.ts';
import type { ConnectionState } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { AUTH_REPROBE_DELAYS_MS, bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import type { RemoteShellSessionInfo } from '../src/ui/shell/app.ts';
import { RETURN_PAUSE_MS } from '../src/ui/terminal/submission.ts';
import {
  address, assertCspCleanHtml, assertNoDomHtmlSinks, browserFixture, button, opened, snapshotEnd, snapshotPart, speak, work,
} from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';
import { capabilities, conversationSite, flow, mockDigest } from './fixtures/ui/site.ts';

const sessionOk: RemoteShellSessionInfo = {
  userId: 'owner-1', email: 'owner@sent-tech.ca', tenantId: 'sentropic', expiresAt: 1_900_000_000_000,
};

const siteConnection = {
  endpoint: 'wss://remote.example/trunk/v1',
  meshId: 'site-test',
  tenantId: 'tenant-test',
  enrolmentRef: 'enrol-test',
};

/** What the site says of itself: it serves, unless a lock or `more` says the contrary. */
const connState = (latches: readonly ('killed' | 'quarantined')[], more: object = {}) => ({
  t: 'conn.state', ch: 0, mode: latches.length ? 'restricted' : 'full', control: latches[0] ?? 'active', controlGrant: false, latches,
  brokerFencePending: false, persisted: true, stateGeneration: null, ...more,
}) as never;

function makeFetch(responses: Record<string, { status: number; body?: unknown }>) {
  const calls: { url: string; method: string; credentials?: RequestCredentials }[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method, credentials: init?.credentials });
    const match = responses[`${method} ${url}`] ?? { status: 404 };
    // An answer to a stop names the one it answers.
    const orderId = new Headers(init?.headers).get('idempotency-key') ?? undefined;
    return new Response(match.body === undefined ? null : JSON.stringify({ ...match.body as object, orderId }), {
      status: match.status, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function desktopFixture() {
  const fixture = browserFixture();
  fixture.window.happyDOM.setInnerWidth(1280);
  fixture.window.happyDOM.setInnerHeight(800);
  const redirects: string[] = [];
  fixture.window.location.replace = (url) => { redirects.push(String(url)); };
  return { ...fixture, redirects };
}
test('should redirect to the IdP login and open zero sockets on 401 session probe', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = makeFetch({ 'GET /auth/session': { status: 401 } });
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  assert.deepEqual(calls, [{ url: '/auth/session', method: 'GET', credentials: 'same-origin' }]);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
  assert.equal(fixture.root.childElementCount, 0);
  assert.equal(fixture.sockets.length, 0);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});
function scriptedSessionFetch(outcomes: (number | 'network' | 'malformed')[]) {
  let calls = 0;
  const fetchImpl = (async (input: URL | RequestInfo) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(url, '/auth/session');
    const next = outcomes[Math.min(calls, outcomes.length - 1)];
    calls++;
    if (next === 'network') throw new TypeError('Failed to fetch');
    if (next === 'malformed') return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(next === 200 ? JSON.stringify(sessionOk) : null, { status: next, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, calls: () => calls };
}
const settleProbe = () => new Promise((resolve) => setTimeout(resolve, 0));
function unavailableCopy(root: HTMLElement) {
  const lang = root.ownerDocument.documentElement.lang === 'fr' ? 'fr' : 'en';
  return { message: messages['session.unavailable'][lang], retry: messages['session.retry'][lang] };
}
test('should redirect exactly once per page load even if a second probe also answers 401', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = scriptedSessionFetch([401]);
  const first = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  const second = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { first.dispose(); second.dispose(); await fixture.window.happyDOM.close(); });
  assert.equal(calls(), 2);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
  assert.equal(fixture.sockets.length, 0);
});
test('should show an inert retry message without redirecting on 503 and network errors, and re-probe on retry', async (t) => {
  for (const failure of [503, 'network'] as const) {
    const fixture = desktopFixture();
    const { fetchImpl, calls } = scriptedSessionFetch([failure, failure, 200]);
    const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
    t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
    const copy = unavailableCopy(fixture.root);
    assert.equal(calls(), 1);
    assert.deepEqual(fixture.redirects, []);
    assert.equal(fixture.sockets.length, 0);
    assert.equal(fixture.root.querySelector('[role="alert"]')!.textContent, copy.message);
    same(fixture.root.querySelector('[style]'), null);

    const retry = button(fixture.root, copy.retry);
    retry.click();
    assert.equal(retry.getAttribute('aria-disabled'), 'true', 'busy, and still in the focus order');
    await settleProbe();
    assert.equal(calls(), 2);
    assert.deepEqual(fixture.redirects, []);
    assert.equal(fixture.root.querySelector('[role="alert"]')!.textContent, copy.message);
    same(fixture.root.ownerDocument.activeElement, button(fixture.root, copy.retry));

    button(fixture.root, copy.retry).click();
    await settleProbe();
    assert.equal(calls(), 3);
    assert.deepEqual(fixture.redirects, []);
    // The account menu keeps the place of its own alert, out of sight until a sign-out fails.
    assert.equal(fixture.root.querySelectorAll('[role="alert"]:not([hidden])').length, 0);
    assert.equal(button(fixture.root, 'Sign out').hidden, false);
    assert.equal(fixture.sockets.length, 1);
  }
});
test('should never redirect on repeated probe failures and redirect once when a retry answers 401', async (t) => {
  const fixture = desktopFixture();
  const failures = [503, 'network', 500, 'malformed', 502, 'network'] as const;
  const { fetchImpl, calls } = scriptedSessionFetch([...failures, 401]);
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  const copy = unavailableCopy(fixture.root);
  for (let attempt = 1; attempt < failures.length; attempt++) {
    button(fixture.root, copy.retry).click();
    await settleProbe();
    assert.equal(calls(), attempt + 1);
    assert.deepEqual(fixture.redirects, []);
    assert.equal(fixture.root.querySelector('[role="alert"]')!.textContent, copy.message);
  }
  button(fixture.root, copy.retry).click();
  await settleProbe();
  assert.equal(calls(), failures.length + 1);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
  assert.equal(fixture.root.childElementCount, 0);
  assert.equal(fixture.sockets.length, 0);
});
test('should keep the session, and say nothing of it, when a page that was cut cannot ask the site about it', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = scriptedSessionFetch([200, 503, 'network']);
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal, schedule() { return () => {}; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  fixture.sockets[0].handlers.close();
  await settleProbe();
  assert.equal(calls(), 2);
  assert.deepEqual(fixture.redirects, []);
  assert.equal(button(fixture.root, 'Sign out').hidden, false);
  assert.doesNotMatch(fixture.root.textContent!, new RegExp(unavailableCopy(fixture.root).message));
});
function scheduledTimers() {
  const timers: { delayMs: number; fn: () => void }[] = [];
  return { timers, schedule(delayMs: number, fn: () => void) { timers.push({ delayMs, fn }); return () => {}; } };
}
const ok = () => new Response(JSON.stringify(sessionOk), { status: 200 });
const unavailable = () => new Response(null, { status: 503 });
/** A page that is loaded, then refused. Each of its questions about the session waits for the answer that the test gives. */
async function questioned(t: TestContext) {
  const fixture = desktopFixture();
  const questions: ((response: Response) => void)[] = [];
  let loaded = false;
  const fetchImpl = (async (url: string) => {
    if (url !== '/auth/session') return new Response(null, { status: 404 });
    if (loaded) return new Promise<Response>((resolve) => { questions.push(resolve); });
    loaded = true;
    return ok();
  }) as unknown as typeof fetch;
  const { timers, schedule } = scheduledTimers();
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal, schedule });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  /** Whether the page doubts the session, after this answer to its last question, or to an older one. */
  const doubted = async (answer?: Response, question = questions.length - 1) => {
    if (answer) questions[question](answer);
    await flow();
    return fixture.root.textContent!.includes(unavailableCopy(fixture.root).message);
  };
  fixture.sockets[0].ready();
  /** The site refuses this session on its last link, as it does when it cannot verify it. */
  const refused = () => fixture.sockets.at(-1)!.handlers.close({ code: 1008 });
  return { fixture, timers, doubted, refused, again: () => button(fixture.root, 'Reconnect').click() };
}
test('should take back its doubt about the session as soon as something proves that it works', async (t) => {
  const { fixture, timers, doubted, refused, again } = await questioned(t);
  refused();
  assert.equal(await doubted(unavailable()), true);
  again();
  fixture.sockets[1].ready();
  assert.equal(await doubted(), false, 'the site has accepted the page again');
  refused();
  again();
  fixture.sockets[2].ready();
  assert.equal(await doubted(unavailable()), false, 'an answer to the question of before comes too late');
  refused();
  assert.equal(await doubted(unavailable()), true);
  timers.at(-1)!.fn();
  assert.equal(await doubted(ok()), false, 'the site knows the session, its link is not back yet');
});
test('should believe the newest question about the session that has an answer, whatever comes late', async (t) => {
  const { doubted, refused, again } = await questioned(t);
  // Each try that fails asks again, before the former question has its answer.
  refused();
  for (let time = 1; time < 6; time++) {
    again();
    refused();
  }
  assert.equal(await doubted(unavailable(), 1), true);
  assert.equal(await doubted(ok(), 0), true, 'it worked before this doubt');
  assert.equal(await doubted(ok(), 3), false, 'it works since');
  assert.equal(await doubted(unavailable(), 2), false, 'it did not work before');
  assert.equal(await doubted(unavailable(), 4), true);
  assert.equal(await doubted(ok(), 5), false);
});
test('should re-probe on a bounded backoff after an auth close probe fails transiently and resume on 200', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = scriptedSessionFetch([200, 503, 'network', 200]);
  const { timers, schedule } = scheduledTimers();
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal, schedule });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  const message = unavailableCopy(fixture.root).message;
  fixture.sockets[0].ready();
  fixture.sockets[0].handlers.close({ code: 4401 });
  await settleProbe();
  assert.equal(calls(), 2);
  assert.deepEqual(timers.map((timer) => timer.delayMs), AUTH_REPROBE_DELAYS_MS.slice(0, 1));
  assert.match(fixture.root.textContent!, new RegExp(message));
  timers[0].fn();
  await settleProbe();
  assert.equal(calls(), 3);
  assert.deepEqual(timers.map((timer) => timer.delayMs), AUTH_REPROBE_DELAYS_MS.slice(0, 2));
  timers[1].fn();
  await settleProbe();
  assert.equal(calls(), 4);
  assert.equal(timers.length, 3);
  timers[2].fn();
  assert.equal(fixture.sockets.length, 2);
  assert.doesNotMatch(fixture.root.textContent!, new RegExp(message));
  assert.deepEqual(fixture.redirects, []);
});
test('should go on asking about the session, every 30 s at most, as long as the site cannot answer', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = scriptedSessionFetch([200, ...Array.from({ length: 8 }, () => [503, 'network'] as const).flat(), 200]);
  const { timers, schedule } = scheduledTimers();
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal, schedule });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  fixture.sockets[0].handlers.close({ code: 1008 });
  await settleProbe();
  const { message } = unavailableCopy(fixture.root);
  for (let fired = 0; fired < 15; fired++) {
    assert.match(fixture.root.textContent!, new RegExp(message));
    timers[fired].fn();
    await settleProbe();
  }
  assert.deepEqual(timers.map((timer) => timer.delayMs), [...AUTH_REPROBE_DELAYS_MS, ...Array.from({ length: 12 }, () => 30_000)]);
  assert.equal(button(fixture.root, 'Sign out').hidden, false);
  // Then it answers: the page goes on by itself.
  timers[15].fn();
  await settleProbe();
  assert.equal(calls(), 18);
  assert.doesNotMatch(fixture.root.textContent!, new RegExp(message));
  timers.at(-1)!.fn();
  assert.equal(fixture.sockets.length, 2);
  assert.deepEqual(fixture.redirects, []);
});
test('should redirect exactly once when an auth close re-probe answers 401 after a transient failure', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = scriptedSessionFetch([200, 503, 401]);
  const { timers, schedule } = scheduledTimers();
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal, schedule });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  fixture.sockets[0].handlers.close({ code: 4401 });
  await settleProbe();
  assert.deepEqual(fixture.redirects, []);
  timers[0].fn();
  await settleProbe();
  assert.equal(calls(), 3);
  assert.equal(timers.length, 1);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
  assert.equal(fixture.sockets.length, 1);
});
test('keeps the conversation alone, updates its status and opens the list from the phone bar', async (t) => {
  const desktop = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const shell = await bootstrapRemoteShell(desktop.root, { fetchImpl, connect: desktop.connect, terminal: desktop.terminal });
  t.after(async () => { shell.dispose(); await desktop.window.happyDOM.close(); });
  const row = { ...work, cliHost: 'claude', workStatus: 'au travail' };
  desktop.sockets[0].ready();
  desktop.sockets[0].emit(snapshotPart(1, 'desk', 's1', [row]));
  desktop.sockets[0].emit(snapshotEnd(2, 'desk', 's1'));
  assert.match(desktop.root.textContent!, /sentropic/);
  const sign = () => button(desktop.root, row.name!).querySelector('.st-chatSessionList__sign[role="img"]')!.getAttribute('aria-label');
  assert.equal(button(desktop.root, row.name!).dataset.tool, '0');
  assert.doesNotMatch(desktop.root.textContent!, /Claude/);
  assert.equal(sign(), 'session open');
  openConversation(desktop.root, row.name!).click();
  desktop.sockets[0].emit(opened);
  const list = desktop.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!;
  assert.equal(list.hidden, false);
  assert.equal(desktop.root.querySelector('#terminal-panel'), null);
  assert.equal(desktop.root.querySelector<HTMLElement>('#conversation')!.hidden, false);
  assert.ok(desktop.root.querySelector('[aria-current="true"]'));
  desktop.sockets[0].emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...row, workStatus: 'idle' }], removes: [] });
  assert.equal(sign(), 'idle');
  assert.equal(desktop.surfaces[0].disposed, false);
  assert.equal(desktop.root.querySelector('[aria-label="Terminal output"]'), null);
  const mobile = browserFixture();
  const realm = window as unknown as typeof mobile.window;
  const before = realm.innerWidth;
  realm.happyDOM.setInnerWidth(390);
  t.after(() => { realm.happyDOM.setInnerWidth(before); });
  const mShell = await bootstrapRemoteShell(mobile.root, { fetchImpl, connect: mobile.connect, terminal: mobile.terminal });
  t.after(async () => { mShell.dispose(); await mobile.window.happyDOM.close(); });
  mobile.sockets[0].ready();
  mobile.sockets[0].emit(snapshotPart(1, 'desk', 'm1', [row]));
  mobile.sockets[0].emit(snapshotEnd(2, 'desk', 'm1'));
  openConversation(mobile.root, row.name!).click();
  assert.equal(mobile.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!.hidden, true);
  button(mobile.root, messages['pane.navigation'].en).click();
  assert.equal(mobile.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!.hidden, false);
});
test('should fence quick-prompt bar by control lease and send a UTF-8 line, then its return', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: standalone(fixture.root, fixture.terminal) });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  fixture.sockets[0].emit(snapshotPart(1, 'desk', 'p1', [work]));
  fixture.sockets[0].emit(snapshotEnd(2, 'desk', 'p1'));
  openConversation(fixture.root, work.name!).click();
  fixture.sockets[0].emit(opened);
  const input = fixture.root.querySelector<HTMLInputElement>('input[aria-label="Send line to terminal"]')!;
  const keys = ['1', '2', '3', 'Esc', 'Tab', '↑', '↓', 'Ctrl-C', 'Enter'];
  const off = (...labels: string[]) => labels.map((label) => button(fixture.root, label).disabled);
  const send = input.form!.querySelector('button')!;
  assert.deepEqual([input.disabled, send.textContent, send.disabled], [false, 'Take control and send', false], 'a text can be written before control');
  assert.ok(off(...keys).every(Boolean));
  button(fixture.root, 'Take control').click();
  fixture.sockets[0].emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.ok(!off('Send', ...keys).some(Boolean));
  input.value = 'yes';
  input.form!.dispatchEvent(new fixture.window.Event('submit', { bubbles: true, cancelable: true }));
  const inputs = () => fixture.sockets[0].sent.filter((record) => record.t === 'term.in');
  assert.equal(inputs()[0].origin, 'user');
  assert.equal(inputs()[0].dataB64, btoa('yes'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fixture.sockets[0].emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'applied' });
  t.mock.timers.tick(RETURN_PAUSE_MS);
  assert.equal(inputs()[1].dataB64, btoa('\r'));
  fixture.sockets[0].emit({ t: 'term.in.ack', ch: 2, inSeq: 2, result: 'applied' });
  assert.equal(input.value, '');
  button(fixture.root, '1').click();
  assert.equal(inputs()[2].dataB64, btoa('1'));
  fixture.sockets[0].emit({ t: 'term.in.ack', ch: 2, inSeq: 3, result: 'uncertain' });
  assert.ok(off('Send', ...keys).every(Boolean));
  fixture.sockets[0].emit({ ...address, t: 'term.ctl.state', state: 'taken-back', epoch: 1 });
  assert.deepEqual([send.textContent, send.disabled], ['Send', true], 'the person looks at the terminal first');
  assert.ok(off(...keys).every(Boolean));
});
test('should reconnect with bounded backoff, confirm Stop all, and build CSP-clean bundle', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'POST /api/v1/kill': { status: 200, body: { ok: true, fenced: true, persisted: true, enforced: true, stateGeneration: '12' } },
  });
  const delays: number[] = [];
  const callbacks: (() => void)[] = [];
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
    schedule(delayMs, fn) { delays.push(delayMs); callbacks.push(fn); return () => {}; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  for (let i = 0; i < 6; i++) { fixture.sockets.at(-1)!.handlers.close(); callbacks.at(-1)!(); }
  assert.deepEqual(delays, [1000, 2000, 4000, 4000, 4000, 4000]);
  fixture.sockets.at(-1)!.ready();
  fixture.sockets.at(-1)!.handlers.close();
  assert.equal(delays.at(-1), 1000);
  button(fixture.root, messages['account.menu'].en).click();
  button(fixture.root, 'Disconnect Remote').click();
  assert.equal(calls.some((call) => call.url === '/api/v1/kill'), false);
  button(fixture.root, 'Confirm').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(calls.some((call) => call.method === 'POST' && call.url === '/api/v1/kill' && call.credentials === 'same-origin'));
  assert.match(fixture.root.querySelector('.remote-latch-banner')!.textContent!, /^You stopped everything/);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const distUi = fileURLToPath(new URL('../dist/ui/', import.meta.url));
  for (const file of ['index.html', 'assets/app.js', 'assets/base.css', 'assets/xterm.css']) assert.ok(existsSync(distUi + file));
  const html = readFileSync(distUi + 'index.html', 'utf8');
  await assertCspCleanHtml(html, {
    scripts: ['/assets/app.js'],
    stylesheets: ['/assets/entropic.css', '/assets/design-system.css', '/assets/xterm.css', '/assets/base.css', '/assets/chat-code.css', '/assets/pane.css'],
  });
  assert.match(html, /data-st-theme="entropic"/);
  assert.match(readFileSync(distUi + 'assets/entropic.css', 'utf8'), /--st-font-sans: Inter,/);
  assert.equal(readFileSync(distUi + 'assets/inter.woff2').toString('ascii', 0, 4), 'wOF2');
  const code = readFileSync(distUi + 'assets/chat-code.css', 'utf8');
  assert.doesNotMatch(code, /@import|url\(/i);
  assert.match(code, /--st-terminal-bg/);
  const css = readFileSync(distUi + 'assets/base.css', 'utf8');
  assert.equal(existsSync(distUi + 'assets/remote.css'), false);
  assert.doesNotMatch(css, /[.]remote-|[.]st-/);
  const components = readFileSync(distUi + 'assets/design-system.css', 'utf8');
  for (const name of ['st-appChrome', 'st-appShell', 'st-button', 'st-codeSnippet', 'st-panelSection']) {
    assert.ok(components.includes('.' + name));
  }
  assert.match(css, /body\s*\{[^}]*var\(--st-font-sans\)/);
  assert.match(css, /@font-face\s*\{[^}]*Inter[^}]*\/assets\/inter\.woff2/);
  const bundle = readFileSync(distUi + 'assets/app.js', 'utf8');
  assertNoDomHtmlSinks(bundle);
  assert.doesNotMatch(html + bundle + css,
    /remote-signin|remote-cta|remote-ui-split|remote-shell-header|remote-row-meta|Sign in with Passkey/);
  // Negative fixtures proving the parsed CSP check rejects attribute-quoted/inline/event payloads.
  for (const hostile of [
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/xterm.css"><link rel="stylesheet" href="/assets/base.css"><script type="module" src="/assets/app.js" data-x="&quot;>&lt;/script&gt;&lt;script&gt;alert(1)"></script></head><body></body></html>',
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/xterm.css"><link rel="stylesheet" href="/assets/base.css"><script type="module" src="/assets/app.js">alert(1)</script></head><body></body></html>',
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/xterm.css"><link rel="stylesheet" href="/assets/base.css"><script type="module" src="/assets/app.js"></script></head><body onclick="alert(1)"></body></html>',
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/xterm.css"><link rel="stylesheet" href="/assets/base.css"><script type="module" src="/assets/app.js"></script></head><body style="color:red"></body></html>',
  ]) {
    await assert.rejects(() => assertCspCleanHtml(hostile, {
      scripts: ['/assets/app.js'],
      stylesheets: ['/assets/xterm.css', '/assets/base.css'],
    }));
  }
  assert.throws(() => assertNoDomHtmlSinks('el.innerHTML = x;'));
  const record = (version: string) => `/*! Compiled with Svelte ${version} */`;
  const exclusion = 'k !== "innerHTML" && k !== "textContent" && k !== "innerText" && setters.push(k)';
  const refusal = record('5.55.7') + exclusion;
  assertNoDomHtmlSinks(refusal);
  for (const other of [exclusion, record('5.55.8') + exclusion, record('5.56.8') + refusal]) {
    assert.throws(() => assertNoDomHtmlSinks(other), /reviewed Svelte version/);
  }
  for (const hostile of [
    refusal + ';' + exclusion, refusal + '; el.innerHTML = x;', 'k !== "innerHTML" && setters.push(k)', 'el["innerHTML"] = x',
    refusal.replace('"innerText"', '"other"'), refusal.replace('!==', '==='), refusal.replace('push(k)', 'push(other)'),
  ]) assert.throws(() => assertNoDomHtmlSinks(hostile), undefined, hostile);
});
test('should keep open terminal across reconnect, send resume from last seq and reconcile remap', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const callbacks: (() => void)[] = [];
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: standalone(fixture.root, fixture.terminal),
    schedule(_delayMs, fn) { callbacks.push(fn); return () => {}; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  const first = fixture.sockets[0];
  first.ready();
  first.emit(snapshotPart(1, 'desk', 'r1', [work]));
  first.emit(snapshotEnd(2, 'desk', 'r1'));
  openConversation(fixture.root, work.name!).click();
  first.emit(opened);
  first.emit({ ...address, t: 'term.out', firstSeq: 1, lastSeq: 2, seg: 0, segLast: true, dataB64: btoa('hello ') });
  first.emit({ ...address, t: 'term.out', firstSeq: 3, lastSeq: 3, seg: 0, segLast: false, dataB64: btoa('wor') });
  button(fixture.root, 'Take control').click();
  first.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  const input = fixture.root.querySelector<HTMLInputElement>('input[aria-label="Send line to terminal"]')!;
  fixture.surfaces[0].callbacks.key('a');
  first.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'applied' });
  const closed = () => ['Send', 'Esc'].map((label) => button(fixture.root, label).disabled);
  assert.deepEqual(closed(), [false, false]);
  input.value = 'written before the cut';

  first.handlers.close();
  assert.equal(fixture.surfaces.length, 1);
  assert.equal(fixture.surfaces[0].disposed, false);
  assert.ok(fixture.root.querySelector('#terminal-panel > section'));
  assert.deepEqual(closed(), [true, true]);

  callbacks.at(-1)!();
  assert.equal(fixture.sockets.length, 2);
  assert.equal(fixture.surfaces.length, 1);
  assert.equal(fixture.surfaces[0].disposed, false);
  const second = fixture.sockets[1];
  second.ready();
  second.serves();
  assert.deepEqual(second.sent.find((record) => record.t === 'resume'), {
    t: 'resume', ch: 2, nodeId: 'desk', sid: work.sid,
    generation: address.generation, incarnation: address.incarnation,
    afterSeq: 2, receivedSegBytes: 3, epoch: 1, lastAckedInSeq: 1,
  });
  second.emit(snapshotPart(1, 'desk', 'r2', [work]));
  second.emit(snapshotEnd(2, 'desk', 'r2'));
  assert.ok(fixture.root.querySelector('[aria-current="true"]'));
  second.emit({ ...opened, controllerEpoch: 1, holderKind: 'remote', latestSeq: 3 });
  assert.ok(second.sent.some((record) => record.t === 'credit' && record.ch === 2));
  assert.match(fixture.root.textContent!, /Checking input delivery/);
  assert.equal(button(fixture.root, 'Esc').disabled, true);
  second.emit({ ...address, t: 'term.in.synced', epoch: 1, syncedThroughInSeq: 1, evicted: false });
  assert.deepEqual(closed(), [false, false]);
  assert.equal(input.value, 'written before the cut');
  assert.deepEqual(second.sent.filter((record) => record.t === 'term.in'), [], 'it waits for the person');
  second.emit({ ...address, t: 'term.out', firstSeq: 3, lastSeq: 3, seg: 1, segLast: true, dataB64: btoa('ld!') });
  assert.equal(fixture.surfaces[0].chunks.map((bytes) => new TextDecoder().decode(bytes)).join(''), 'hello world!');
});
test('should end terminal and not schedule reconnect on socket close when autoReconnect is off', async (t) => {
  const fixture = desktopFixture();
  const states: ConnectionState[] = [];
  let scheduled = 0;
  const app = mountWithTerminal(fixture.root, {
    ...fixture, autoReconnect: false,
    schedule(_delayMs, _fn) { scheduled++; return () => {}; },
    onConnectionState(state) { states.push(state); },
  });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 's1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 's1'));
  openConversation(fixture.root, work.name!).click();
  socket.emit(opened);
  socket.handlers.close();
  assert.equal(scheduled, 0);
  assert.equal(states.at(-1), 'closed');
  assert.match(fixture.root.textContent!, /Disconnected/);
  assert.equal(button(fixture.root, 'Reconnect').hidden, false);
  assert.equal(fixture.root.querySelector<HTMLInputElement>('input[aria-label="Send line to terminal"]')!.readOnly, true);
  assert.equal(button(fixture.root, 'Send').disabled, true);
});
test('should re-probe /auth/session on every reconnect and redirect to login when session is gone', async (t) => {
  const fixture = desktopFixture();
  let sessionStatus = 200;
  let sessionCalls = 0;
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(url, '/auth/session');
    assert.equal(init?.credentials, 'same-origin');
    sessionCalls++;
    return new Response(sessionStatus === 200 ? JSON.stringify(sessionOk) : null, {
      status: sessionStatus, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  let cancelled = false;
  const callbacks: (() => void)[] = [];
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
    schedule(_delayMs, fn) { callbacks.push(fn); return () => { cancelled = true; }; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  fixture.sockets[0].emit(snapshotPart(1, 'desk', 'a1', [work]));
  fixture.sockets[0].emit(snapshotEnd(2, 'desk', 'a1'));
  openConversation(fixture.root, work.name!).click();
  fixture.sockets[0].emit(opened);

  // First reconnect succeeds while session is still valid.
  fixture.sockets[0].handlers.close();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sessionCalls, 2);
  assert.deepEqual(fixture.redirects, []);
  callbacks.at(-1)!();
  fixture.sockets[1].ready();

  // Session expires server-side before next disconnect -> fail closed.
  sessionStatus = 401;
  fixture.sockets[1].handlers.close();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sessionCalls, 3);
  assert.equal(cancelled, true);
  assert.equal(fixture.surfaces[0].disposed, true);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
  assert.doesNotMatch(fixture.root.textContent!, /Disconnect Remote|Sign out/);
  assert.equal(fixture.sockets.length, 2);
});
test('should re-probe /auth/session immediately on server auth close codes and fail closed', async (t) => {
  for (const closeCode of [1008, 4401]) {
    const fixture = desktopFixture();
    let sessionStatus = 200;
    let sessionCalls = 0;
    const fetchImpl = (async (input: URL | RequestInfo) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url !== '/auth/session') return new Response(null, { status: 404 });
      sessionCalls++;
      return new Response(sessionStatus === 200 ? JSON.stringify(sessionOk) : null, {
        status: sessionStatus, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    let scheduled = 0;
    const shell = await bootstrapRemoteShell(fixture.root, {
      fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
      schedule() { scheduled++; return () => {}; },
    });
    t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
    fixture.sockets[0].ready();
    sessionStatus = 401;
    fixture.sockets[0].handlers.close({ code: closeCode });
    assert.equal(scheduled, 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sessionCalls, 2);
    assert.equal(scheduled, 0);
    assert.equal(fixture.sockets.length, 1);
    assert.deepEqual(fixture.redirects, ['/auth/login']);
  }

  // When an auth close code (e.g. 1008) occurs while session is still valid, reconnect resumes after probe.
  const validFixture = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const callbacks: (() => void)[] = [];
  const shell = await bootstrapRemoteShell(validFixture.root, {
    fetchImpl, connect: validFixture.connect, terminal: validFixture.terminal,
    schedule(_delayMs, fn) { callbacks.push(fn); return () => {}; },
  });
  t.after(async () => { shell.dispose(); await validFixture.window.happyDOM.close(); });
  validFixture.sockets[0].ready();
  validFixture.sockets[0].handlers.close({ code: 1008 });
  assert.equal(callbacks.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(callbacks.length, 1);
  callbacks[0]();
  assert.equal(validFixture.sockets.length, 2);
});
test('should disarm Stop all confirmation on reconnect so stale arming cannot trigger kill', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl, calls } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'POST /api/v1/kill': { status: 200, body: { ok: true, fenced: true, persisted: true, enforced: true, stateGeneration: '9' } },
  });
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
    schedule() { return () => {}; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  button(fixture.root, messages['account.menu'].en).click();
  button(fixture.root, 'Disconnect Remote').click();
  const confirmPanel = fixture.root.querySelector<HTMLElement>('[role="group"][aria-label="Disconnect Remote"]')!;
  assert.equal(confirmPanel.hidden, false);

  fixture.sockets[0].handlers.close();
  assert.equal(confirmPanel.hidden, true);
  assert.equal(button(fixture.root, 'Disconnect Remote').disabled, false);
  button(fixture.root, 'Confirm').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.some((call) => call.url === '/api/v1/kill'), false);
});
test('should keep session mounted on failed Sign out and return to sign-in only on HTTP ok', async (t) => {
  const fixture = desktopFixture();
  let logoutMode: '500' | 'reject' | '200' = '500';
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/auth/session') {
      return new Response(JSON.stringify(sessionOk), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.equal(url, '/auth/logout');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.redirect, 'manual');
    if (logoutMode === 'reject') throw new Error('network down');
    return new Response(null, { status: logoutMode === '200' ? 204 : 500 });
  }) as typeof fetch;
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();

  // HTTP 500 -> keep session mounted and report the error.
  button(fixture.root, 'Sign out').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fixture.redirects, []);
  assert.equal(button(fixture.root, 'Sign out').getAttribute('aria-busy'), 'false');
  assert.match(fixture.root.textContent!, /Sign-out failed/);

  // Network rejection -> keep session mounted and report the error.
  logoutMode = 'reject';
  button(fixture.root, 'Sign out').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fixture.redirects, []);
  assert.equal(button(fixture.root, 'Sign out').getAttribute('aria-busy'), 'false');
  assert.match(fixture.root.textContent!, /Sign-out failed/);

  // HTTP 204 -> dispose remote and redirect to login.
  logoutMode = '200';
  button(fixture.root, 'Sign out').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fixture.redirects, ['/auth/login']);
  assert.equal(fixture.sockets[0].closed, true);
});
test('should go to the sign-in when Sign out finds the session already over', async (t) => {
  const fixture = desktopFixture();
  const fetchImpl = (async (input: URL | RequestInfo) => String(input) === '/auth/session'
    ? Response.json(sessionOk) : new Response(null, { status: 401 })) as typeof fetch;
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  button(fixture.root, 'Sign out').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fixture.redirects, ['/auth/login']);
});
test('should follow a 401 session check to sign-in after a failed Sign out', async (t) => {
  const fixture = desktopFixture();
  let sessionStatus = 200;
  let logoutStarted = false;
  let releaseLogout!: () => void;
  const logoutGate = new Promise<void>((resolve) => { releaseLogout = resolve; });
  const fetchImpl = (async (input: URL | RequestInfo) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/auth/session') {
      return new Response(sessionStatus === 200 ? JSON.stringify(sessionOk) : null, {
        status: sessionStatus, headers: { 'content-type': 'application/json' },
      });
    }
    assert.equal(url, '/auth/logout');
    logoutStarted = true;
    await logoutGate;
    return new Response(null, { status: 503 });
  }) as typeof fetch;
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
    schedule() { return () => {}; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();

  // While sign-out is running, a 401 probe does not leave the page.
  button(fixture.root, 'Sign out').click();
  await settleProbe();
  assert.equal(logoutStarted, true);
  sessionStatus = 401;
  fixture.sockets[0].handlers.close({ code: 4401 });
  await settleProbe();
  assert.deepEqual(fixture.redirects, []);

  // After sign-out fails, a fresh 401 probe leads to the sign-in page.
  releaseLogout();
  await settleProbe();
  assert.deepEqual(fixture.redirects, []);
  button(fixture.root, 'Reconnect').click();
  fixture.sockets[1].handlers.close({ code: 4401 });
  await settleProbe();
  assert.deepEqual(fixture.redirects, ['/auth/login']);
});
test('should keep the page for a retry when the connection of a failed Sign out is refused', async (t) => {
  const fixture = desktopFixture();
  let sessionStatus = 200;
  const fetchImpl: typeof fetch = async (url) => url === '/auth/logout' ? new Response(null, { status: 503 })
    : sessionStatus === 200 ? Response.json(sessionOk) : new Response(null, { status: sessionStatus });
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, schedule: () => () => {} });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  button(fixture.root, 'Sign out').click();
  await flow();

  // The refusal comes after the 503, on the connection of that attempt.
  sessionStatus = 401;
  fixture.sockets[0].handlers.close({ code: 4401 });
  await flow();
  assert.deepEqual(fixture.redirects, []);
  assert.match(fixture.root.textContent!, /Sign-out failed/);
  assert.equal(button(fixture.root, 'Sign out').getAttribute('aria-busy'), 'false');

  // The next connection is refused on its own account.
  button(fixture.root, 'Reconnect').click();
  fixture.sockets[1].handlers.close({ code: 4401 });
  await flow();
  assert.deepEqual(fixture.redirects, ['/auth/login']);
});
test('should drive split-pane visibility from matchMedia(min-width: 48rem) rather than innerWidth', async (t) => {
  const fixture = browserFixture();
  fixture.window.happyDOM.setInnerWidth(800);
  fixture.window.happyDOM.setInnerHeight(800);
  let wide = false;
  const listeners = new Set<() => void>();
  const origMatchMedia = fixture.window.matchMedia.bind(fixture.window);
  fixture.window.matchMedia = ((query: string) => {
    if (query !== '(min-width: 48rem)') return origMatchMedia(query);
    return {
      media: query,
      get matches() { return wide; },
      addEventListener(_type: string, fn: () => void) { listeners.add(fn); },
      removeEventListener(_type: string, fn: () => void) { listeners.delete(fn); },
    } as unknown as MediaQueryList;
  }) as typeof fixture.window.matchMedia;

  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  fixture.sockets[0].emit(snapshotPart(1, 'desk', 'mm1', [work]));
  fixture.sockets[0].emit(snapshotEnd(2, 'desk', 'mm1'));
  openConversation(fixture.root, work.name!).click();
  fixture.sockets[0].emit(opened);

  const list = fixture.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!;
  assert.equal(list.hidden, true);
  wide = true;
  for (const fn of listeners) fn();
  assert.equal(list.hidden, false);
  app.dispose();
  assert.equal(listeners.size, 0);
});

test('AppChrome says that no workstation is there, then that no session is, in both languages and without reconnecting', async (t) => {
  const fixture = browserFixture();
  const { root, window } = fixture;
  const { fetchImpl } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'GET /api/v1/enrollment/site-connection': { status: 200, body: siteConnection },
  });
  const shell = await bootstrapRemoteShell(root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await window.happyDOM.close(); });
  const header = root.querySelector<HTMLElement>('.st-appShell--workspace header.st-appHeader')!;
  assert.match(header.textContent!, /SentropicRemote/);
  const account = header.querySelector<HTMLElement>('#account-actions')!;
  assert.equal(account.hidden, true);
  button(header, 'Account').click();
  flushSync();
  assert.equal(account.hidden, false);
  assert.match(account.textContent!, /owner@sent-tech\.ca.*Sign out/);
  button(header, 'Account').click();
  assert.ok(root.querySelector('aside.st-appShell__navigationPanel.st-navShell'));
  const main = root.querySelector<HTMLElement>('main#main-panel.st-appShell__main')!;
  same(main.querySelector('code'), null);
  const [socket] = fixture.sockets;
  socket.ready();
  await settleProbe();
  await settleProbe();
  same(main.querySelector('code'), null);
  assert.equal(main.querySelector('.st-empty-state__title')?.textContent, 'No workstation connected.');
  assert.doesNotMatch(root.textContent!, /Waiting for sessions/);
  speak(root, 'fr');
  assert.equal(window.document.documentElement.lang, 'fr');
  assert.equal(main.querySelector('h2')?.textContent, 'Aucun poste connecté.');
  assert.equal(main.querySelector('.st-empty-state__message')?.textContent, messages['workstation.gone'].fr);
  socket.emit({ ...snapshotEnd(1, 'studio', 'a'), partCount: 0, totalRows: 0 });
  assert.equal(main.querySelector('h2')?.textContent, 'Aucune session disponible');
  assert.equal(fixture.sockets.length, 1);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 2, nodeId: 'studio', upserts: [work], removes: [] });
  assert.equal(main.querySelector('h2')?.textContent, 'Sélectionner une session');
  openConversation(root, work.name!).click();
  socket.emit(opened);
  assert.throws(() => button(main, 'Prendre le contrôle'));
  assert.equal(main.querySelector('#terminal-panel'), null);
  speak(root, 'en');
  assert.equal(fixture.surfaces.length, 1);
  assert.equal(fixture.surfaces[0].disposed, false);
  assert.throws(() => button(main, 'Take control'));
  assert.ok(main.querySelector('#conversation:not([hidden])'));
  assert.equal(socket.sent.filter((frame) => frame.t === 'term.open').length, 1);
});

test('should request the site connection again at the next connection', async (t) => {
  const fixture = browserFixture();
  let calls = 0;
  const app = mountRemote(fixture.root, { ...fixture, onUnlinked: () => { calls++; } });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  assert.equal(calls, 1);
  app.switchTenant();
  fixture.sockets[1].ready();
  assert.equal(calls, 2);
});

test('an empty page says that the site resumes while it holds, and leaves a lock to the card at the top of the page', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  app.siteAnswered();
  const panel = fixture.root.querySelector<HTMLElement>('.st-empty-state')!;
  const list = () => [...fixture.root.querySelectorAll('aside > .st-filterBar [role=status], [data-zone=tree]')].map((node) => node.textContent).join('').trim();
  /** The title and the words of the panel. */
  const shown = () => panel.hidden ? [] : [...panel.querySelectorAll('h2, .st-empty-state__content p, code')].map((node) => node.textContent);
  const free = shown();
  assert.deepEqual(free, [messages['empty.none'].en, messages['workstation.gone'].en]);

  // A silent database, an audit that does not write, and a lock that this page has never heard of: nobody has to do anything.
  for (const more of [{ reason: 'broker-generation-unconfirmed', brokerFencePending: true }, { reason: 'audit-unavailable' }, { control: 'held', latches: ['held'] }]) {
    socket.emit(connState([], { mode: 'restricted', ...more }));
    assert.deepEqual([shown(), list()], [['Resuming…', 'The site resumes by itself.'], '']);
  }
  fixture.window.document.documentElement.lang = 'fr';
  app.localize();
  assert.deepEqual([shown(), list()], [['Reprise en cours…', 'Le site reprend seul.'], '']);
  fixture.window.document.documentElement.lang = 'en';
  app.localize();
  socket.emit(connState([]));
  assert.deepEqual(shown(), free);

  // The card at the top of the page speaks alone of a lock.
  for (const latch of ['quarantined', 'killed'] as const) {
    socket.emit(connState([latch]));
    assert.deepEqual([shown(), list()], [[], ''], latch);
    socket.emit(connState([]));
    assert.deepEqual(shown(), free, latch);
  }
  // The workstation is back, and shares nothing yet.
  socket.emit({ ...snapshotEnd(1, 'desk', 'a'), partCount: 0, totalRows: 0 });
  assert.deepEqual(shown(), ['No sessions available', '']);
});

test('the sessions on screen stay while the site holds or is stopped, and the line above them says what is true', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = fixture;
  socket.ready();
  socket.emit(snapshotPart(1, 'studio', 'a', [work]));
  socket.emit(snapshotEnd(2, 'studio', 'a'));
  const now = () => [root.querySelector('aside [role=status]')!.textContent, root.querySelector<HTMLElement>('.st-empty-state')!.hidden,
    root.querySelector('aside')!.textContent!.includes(work.name!)];
  assert.deepEqual(now(), ['', false, true]);
  socket.emit(connState([], { mode: 'restricted', reason: 'broker-generation-unconfirmed', brokerFencePending: true }));
  for (const [lang, words] of [['fr', 'Reprise en cours…'], ['en', 'Resuming…']] as const) {
    fixture.window.document.documentElement.lang = lang;
    app.localize();
    assert.deepEqual(now(), [words, true, true]);
    assert.doesNotMatch(root.textContent!, /lock|server|passkey|verrou|serveur/i);
  }
  socket.emit(connState([]));
  assert.deepEqual(now(), ['', false, true]);
  // The card says a stop. Its lift gives no session back: the workstation comes after it.
  socket.emit(connState(['killed']));
  assert.deepEqual(now(), ['', true, true]);
  socket.emit({ ...snapshotEnd(3, 'studio', 'cut'), partCount: 0, totalRows: 0, offline: true });
  socket.emit(connState([]));
  assert.deepEqual([now(), root.querySelector('.st-empty-state p')!.textContent], [['', false, true], messages['workstation.gone'].en]);
  socket.emit(snapshotPart(4, 'studio', 'b', [work]));
  socket.emit(snapshotEnd(5, 'studio', 'b'));
  assert.deepEqual(now(), ['', false, true]);
});

test('should grant the catalogue credit again when a restricted connection becomes full', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  const credits = () => fixture.sockets[0].sent.filter(r => r.t === 'credit' && r.ch === 1).length;
  assert.equal(credits(), 1);
  fixture.sockets[0].emit(connState([]));
  assert.equal(credits(), 1, 'a first full hint grants nothing extra');
  fixture.sockets[0].emit(connState([], { mode: 'restricted', brokerFencePending: true }));
  assert.equal(credits(), 1);
  fixture.sockets[0].emit(connState([]));
  assert.equal(credits(), 2, 'the return of the site grants the catalogue credit again');
});

test('401 on sign-out redirects directly to the sign-in page', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'POST /auth/logout': { status: 401 },
  });
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  button(fixture.root, 'Sign out').click();
  await flow();
  assert.deepEqual(fixture.redirects, ['/auth/login']);
  assert.equal(fixture.sockets[0].closed, true);
});

const signOutGroup = (root: HTMLElement) => root.querySelector<HTMLElement>('[role=group][aria-label="Sign out"]')!;

test('sign-out confirms when a text waits, erases before logout, and finishes offline sign-out later', async (t) => {
  const backend = createMemoryBackend();
  const now = () => 5_000;
  const person = await remotePersonMark(sessionOk.tenantId, sessionOk.userId);
  const digest = await sessionDigest('desk', work);
  const seed = async () => {
    const s = openKeptStore({ installed: true, backend, channel: null, now });
    const synced = await s.syncOwner({ person, sessionEndsAt: sessionOk.expiresAt });
    await s.putText('remote-draft:' + digest, {
      digest, text: 'Unsent draft', title: work.name!, updatedAt: 5_000, state: 'draft', windowId: 'w1',
    }, { person, generation: synced!.generation });
    s.close();
  };
  await seed();

  // 1. Waiting text triggers one question; Cancel keeps text; Confirm erases BEFORE POST /auth/logout.
  const f1 = desktopFixture();
  const order: string[] = [];
  let logoutStatus: number | 'network' = 204;
  const fetch1 = (async (input: URL | RequestInfo) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/auth/session') return new Response(JSON.stringify(sessionOk), { status: 200 });
    if (url === '/auth/logout') {
      order.push('logout:texts=' + backend.data.texts.size);
      if (logoutStatus === 'network') throw new TypeError('offline');
      return new Response(null, { status: logoutStatus });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const kept1 = openKeptStore({ installed: true, backend, channel: null, now, storage: f1.window.localStorage as unknown as Storage });
  const shell1 = await bootstrapRemoteShell(f1.root, { fetchImpl: fetch1, connect: f1.connect, terminal: f1.terminal, kept: kept1, now });
  button(f1.root, 'Account').click();
  button(f1.root, 'Sign out').click();
  assert.match(f1.root.textContent!, new RegExp(messages['account.signOutPendingText'].en));
  assert.deepEqual(order, []);
  button(signOutGroup(f1.root), 'Cancel').click();
  assert.equal(backend.data.texts.size, 1, 'cancel keeps stored text');
  // The header takes another sign-out once the first press has settled.
  await flow();
  button(f1.root, 'Account').click();
  button(f1.root, 'Sign out').click();
  button(signOutGroup(f1.root), 'Confirm').click();
  await flow();
  assert.deepEqual(order, ['logout:texts=0']);
  assert.deepEqual(f1.redirects, ['/auth/login']);
  shell1.dispose(); kept1.close(); await f1.window.happyDOM.close();

  // 2. Offline sign-out erases first, records per-site mark, and finishes on next online start only for matching session.
  await seed();
  logoutStatus = 'network';
  const f2 = desktopFixture();
  const kept2 = openKeptStore({ installed: true, backend, channel: null, now, storage: f2.window.localStorage as unknown as Storage });
  const shell2 = await bootstrapRemoteShell(f2.root, { fetchImpl: fetch1, connect: f2.connect, terminal: f2.terminal, kept: kept2, now });
  button(f2.root, 'Account').click();
  button(f2.root, 'Sign out').click();
  button(signOutGroup(f2.root), 'Confirm').click();
  await flow();
  assert.equal(backend.data.texts.size, 0);
  assert.equal(f2.root.querySelector('[role="alert"]')!.textContent, messages['account.signOutOffline'].en);
  assert.equal(f2.root.textContent?.includes(messages['stop.remote'].en), false);
  const mark = readPendingSignOut(f2.window.localStorage as unknown as Storage, REMOTE_PENDING_SIGNOUT_KEY);
  assert.deepEqual(mark, { person, sessionEndsAt: sessionOk.expiresAt });
  const saved = f2.window.localStorage.getItem(REMOTE_PENDING_SIGNOUT_KEY)!;
  shell2.dispose(); kept2.close(); await f2.window.happyDOM.close();

  // Next start online with same session completes logout and clears mark.
  logoutStatus = 204;
  const f3 = desktopFixture();
  f3.window.localStorage.setItem(REMOTE_PENDING_SIGNOUT_KEY, saved);
  const kept3 = openKeptStore({ installed: true, backend, channel: null, now, storage: f3.window.localStorage as unknown as Storage });
  const shell3 = await bootstrapRemoteShell(f3.root, { fetchImpl: fetch1, connect: f3.connect, terminal: f3.terminal, kept: kept3, now });
  assert.deepEqual(f3.redirects, ['/auth/login']);
  assert.equal(f3.window.localStorage.getItem(REMOTE_PENDING_SIGNOUT_KEY), null);
  shell3.dispose(); kept3.close(); await f3.window.happyDOM.close();

  // Newer session (different expiresAt) drops the stale mark without logging out.
  const f4 = desktopFixture();
  f4.window.localStorage.setItem(REMOTE_PENDING_SIGNOUT_KEY, saved);
  const newer = { ...sessionOk, expiresAt: sessionOk.expiresAt + 60_000 };
  const { fetchImpl: fetchNew, calls: callsNew } = makeFetch({ 'GET /auth/session': { status: 200, body: newer } });
  const kept4 = openKeptStore({ installed: true, backend, channel: null, now, storage: f4.window.localStorage as unknown as Storage });
  const shell4 = await bootstrapRemoteShell(f4.root, { fetchImpl: fetchNew, connect: f4.connect, terminal: f4.terminal, kept: kept4, now });
  t.after(async () => { shell4.dispose(); kept4.close(); await f4.window.happyDOM.close(); });
  assert.deepEqual(f4.redirects, []);
  assert.equal(callsNew.some((c) => c.url === '/auth/logout'), false);
  assert.equal(f4.window.localStorage.getItem(REMOTE_PENDING_SIGNOUT_KEY), null);
});

test('an accepted session with an unfinished sign-out can confirm an emergency stop without opening sessions', async (t) => {
  const fixture = desktopFixture();
  const storage = fixture.window.localStorage as unknown as Storage;
  const person = await remotePersonMark(sessionOk.tenantId, sessionOk.userId);
  const mark = { person, sessionEndsAt: sessionOk.expiresAt };
  recordPendingSignOut(mark, storage, REMOTE_PENDING_SIGNOUT_KEY);
  const { fetchImpl, calls } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'POST /auth/logout': { status: 503 },
  });
  const orders: { orderId: string; revokeKey: boolean }[] = [];
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, storage, fetchImpl: async (input, init) => {
    if (input !== '/api/v1/kill') return fetchImpl(input, init);
    const order = JSON.parse(String(init?.body)) as (typeof orders)[number];
    orders.push(order);
    return Response.json({ orderId: order.orderId, ok: true, fenced: true, persisted: true, enforced: true, stateGeneration: '1' });
  } });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  assert.equal(fixture.sockets.length, 0);
  assert.equal(fixture.root.querySelector('[role=alert]')?.textContent, messages['account.signOutUnfinished'].en);
  fixture.window.dispatchEvent(new fixture.window.Event('online'));
  await flow();
  assert.equal(calls.filter(({ url }) => url === '/auth/logout').length, 1);
  button(fixture.root, 'Disconnect Remote').click();
  const confirm = fixture.root.querySelector<HTMLElement>('[role=group][aria-label="Disconnect Remote"]')!;
  assert.match(confirm.textContent!, /To reopen it, you will need your passkey/);
  assert.equal(orders.length, 0);
  button(confirm, 'Confirm').click();
  await flow();
  assert.equal(orders.length, 1);
  assert.ok(orders[0].orderId);
  assert.equal(orders[0].revokeKey, false);
  assert.equal(fixture.root.querySelector('[role=status]')?.textContent, messages['stop.done'].en);
  assert.deepEqual(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY), mark);
  assert.deepEqual(fixture.redirects, []);
});

test('a pending sign-out on a refused session is sent once more and its mark goes only when it is recorded', async (t) => {
  const mark = { person: 'person', sessionEndsAt: sessionOk.expiresAt };
  // A site that answers waits for the button. A request without an answer leaves again with the network.
  for (const first of [503, 'network'] as const) {
    const fixture = desktopFixture();
    const storage = fixture.window.localStorage as unknown as Storage;
    const kept = openKeptStore({ installed: true, backend: createMemoryBackend(), channel: null, storage });
    recordPendingSignOut(mark, storage, REMOTE_PENDING_SIGNOUT_KEY);
    let logoutStatus: number | 'network' = first;
    let logouts = 0;
    const fetchImpl: typeof fetch = async (url) => {
      if (url === '/auth/session') return new Response(null, { status: 401 });
      assert.equal(url, '/auth/logout');
      logouts += 1;
      if (logoutStatus === 'network') throw new TypeError('offline');
      return new Response(null, { status: logoutStatus });
    };
    const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, kept, storage });
    t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
    await flow();
    assert.equal(logouts, 1);
    assert.deepEqual(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY), mark);
    const message = first === 'network' ? 'account.signOutOffline' : 'account.signOutUnfinished';
    assert.equal(fixture.root.querySelector('[role=alert]')?.textContent, messages[message].en);
    assert.deepEqual(fixture.redirects, []);

    logoutStatus = 204;
    fixture.window.dispatchEvent(new fixture.window.Event('online'));
    await flow();
    assert.equal(logouts, first === 'network' ? 2 : 1);
    if (first === 503) button(fixture.root, 'Try again').click();
    await flow();
    assert.equal(logouts, 2);
    assert.equal(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY), null);
    assert.deepEqual(fixture.redirects, ['/auth/login']);
  }
});

test('Try again recovers after either sign-out request goes unanswered for ten seconds', async (t) => {
  const fixture = desktopFixture();
  const storage = fixture.window.localStorage as unknown as Storage;
  recordPendingSignOut({ person: 'person', sessionEndsAt: sessionOk.expiresAt }, storage, REMOTE_PENDING_SIGNOUT_KEY);
  let mode: 'offline' | 'probe' | 'logout' | 'finish' = 'offline';
  let request: AbortSignal | null | undefined;
  const postStarted = Promise.withResolvers<void>();
  const fetchImpl: typeof fetch = async (url, init) => {
    if (mode === 'offline') return new Response(null, { status: 503 });
    if (mode === 'probe' || (mode === 'logout' && url === '/auth/logout')) {
      request = init?.signal;
      if (mode === 'logout') postStarted.resolve();
      return new Promise<Response>(() => {});
    }
    return new Response(null, { status: url === '/auth/session' ? 401 : 204 });
  };
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, storage });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const hang of ['probe', 'logout'] as const) {
    mode = hang;
    button(fixture.root, 'Try again').click();
    if (hang === 'logout') await postStarted.promise;
    t.mock.timers.tick(9_999);
    assert.equal(request?.aborted, false);
    t.mock.timers.tick(1);
    await flow();
    assert.equal(request?.aborted, true);
    assert.deepEqual(fixture.redirects, []);
  }
  mode = 'finish';
  button(fixture.root, 'Try again').click();
  await flow();
  assert.deepEqual(fixture.redirects, ['/auth/login']);
});

test('a refusal clearing local copies leaves the result to the sign-out in progress', async (t) => {
  const fixture = desktopFixture();
  const storage = fixture.window.localStorage as unknown as Storage;
  const kept = openKeptStore({ installed: true, backend: createMemoryBackend(), channel: null, storage });
  const clearing = Promise.withResolvers<void>();
  const copiesCleared = Promise.withResolvers<void>();
  const logoutStarted = Promise.withResolvers<void>();
  const logoutReply = Promise.withResolvers<Response>();
  kept.clearCopies = () => { clearing.resolve(); return copiesCleared.promise; };
  let sessionStatus = 200;
  const fetchImpl: typeof fetch = async (url) => {
    if (url === '/auth/session') return sessionStatus === 200 ? Response.json(sessionOk) : new Response(null, { status: sessionStatus });
    assert.equal(url, '/auth/logout');
    logoutStarted.resolve();
    return logoutReply.promise;
  };
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, kept, storage });
  t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  sessionStatus = 401;
  fixture.sockets[0].handlers.close({ code: 4401 });
  await clearing.promise;
  button(fixture.root, 'Sign out').click();
  await logoutStarted.promise;
  copiesCleared.resolve();
  await flow();
  assert.deepEqual(fixture.redirects, []);
  logoutReply.resolve(new Response(null, { status: 503 }));
  await flow();
  assert.ok(button(fixture.root, 'Try again'));
  assert.ok(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY));
  assert.deepEqual(fixture.redirects, []);
});

test('the focused retry on an open page waits for the pending sign-out request', async (t) => {
  const fixture = desktopFixture();
  const storage = fixture.window.localStorage as unknown as Storage;
  const kept = openKeptStore({ installed: false, backend: createMemoryBackend(), channel: null, storage });
  const logoutReply = Promise.withResolvers<Response>();
  let probes = 0;
  let logouts = 0;
  const fetchImpl: typeof fetch = async (url) => {
    if (url === '/auth/session') return ++probes === 1 ? Response.json(sessionOk) : new Response(null, { status: 401 });
    assert.equal(url, '/auth/logout');
    return ++logouts === 1 ? logoutReply.promise : new Response(null, { status: 204 });
  };
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, kept, storage });
  t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  recordPendingSignOut({ person: 'person', sessionEndsAt: sessionOk.expiresAt }, storage, REMOTE_PENDING_SIGNOUT_KEY);
  fixture.sockets[0].handlers.close({ code: 4401 });
  await flow();
  const retry = button(fixture.root, 'Try again');
  const focusedWhileSettling = fixture.window.document.activeElement;
  retry.click();
  fixture.window.dispatchEvent(new fixture.window.Event('online'));
  await flow();
  assert.equal(probes, 2);
  assert.equal(logouts, 1);
  assert.equal(focusedWhileSettling, retry);
  logoutReply.resolve(new Response(null, { status: 503 }));
  await flow();
  assert.equal(fixture.window.document.activeElement, button(fixture.root, 'Try again'));
  button(fixture.root, 'Try again').click();
  await flow();
  assert.equal(logouts, 2);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
});

test('an open page that the site refuses finishes a pending sign-out before the sign-in', async (t) => {
  const fixture = desktopFixture();
  const storage = fixture.window.localStorage as unknown as Storage;
  const kept = openKeptStore({ installed: true, backend: createMemoryBackend(), channel: null, now: () => 5_000, storage });
  let sessionStatus = 200;
  let logoutStatus = 503;
  let logouts = 0;
  const fetchImpl: typeof fetch = async (url) => {
    if (url === '/auth/logout') { logouts += 1; return new Response(null, { status: logoutStatus }); }
    return sessionStatus === 200 ? Response.json(sessionOk) : new Response(null, { status: sessionStatus });
  };
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, kept, storage, now: () => 5_000 });
  t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();

  // Another window of the app signed out, and the site has not recorded it yet.
  const mark = { person: await remotePersonMark(sessionOk.tenantId, sessionOk.userId), sessionEndsAt: sessionOk.expiresAt };
  recordPendingSignOut(mark, storage, REMOTE_PENDING_SIGNOUT_KEY);
  sessionStatus = 401;
  fixture.sockets[0].handlers.close({ code: 4401 });
  await flow();
  assert.equal(logouts, 1);
  assert.deepEqual(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY), mark);
  assert.equal(fixture.root.querySelector('[role=alert]')?.textContent, messages['account.signOutUnfinished'].en);
  assert.deepEqual(fixture.redirects, []);

  logoutStatus = 401;
  button(fixture.root, 'Try again').click();
  await flow();
  assert.equal(logouts, 2);
  assert.equal(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY), null);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
});

test('browser tab sign-out erases shared kept storage', async (t) => {
  const backend = createMemoryBackend();
  const person = await remotePersonMark(sessionOk.tenantId, sessionOk.userId);
  const appStore = openKeptStore({ installed: true, backend, channel: null, now: () => 5_000 });
  const synced = await appStore.syncOwner({ person, sessionEndsAt: sessionOk.expiresAt });
  await appStore.putText('remote-draft:abc', { digest: 'abc', text: 'kept', title: 'S', updatedAt: 5_000, state: 'draft', windowId: 'a' }, { person, generation: synced!.generation });
  appStore.close();

  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk }, 'POST /auth/logout': { status: 204 } });
  const tabStore = openKeptStore({ installed: false, backend, channel: null, storage: fixture.window.localStorage as unknown as Storage });
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal, kept: tabStore });
  t.after(async () => { shell.dispose(); tabStore.close(); await fixture.window.happyDOM.close(); });
  button(fixture.root, 'Sign out').click();
  await flow();
  assert.equal(backend.data.texts.size, 0);
  assert.deepEqual(fixture.redirects, ['/auth/login']);
});

test('failed erase still posts logout and the next online session can retry erasing', async (t) => {
  const fixture = desktopFixture();
  const backend = createMemoryBackend();
  const now = () => 5_000;
  const storage = fixture.window.localStorage as unknown as Storage;
  const kept = openKeptStore({ installed: true, backend, channel: null, now, storage });
  const person = await remotePersonMark(sessionOk.tenantId, sessionOk.userId);
  const synced = await kept.syncOwner({ person, sessionEndsAt: sessionOk.expiresAt });
  const digest = await sessionDigest('desk', work);
  await kept.putText('remote-draft:' + digest, {
    digest, text: 'Private draft', title: work.name, updatedAt: now(), state: 'draft', windowId: 'w1',
  }, { person, generation: synced!.generation });
  const calls: string[] = [];
  const erase = kept.erase;
  kept.erase = () => { calls.push('erase'); return erase(); };
  const fetchImpl: typeof fetch = async (url) => {
    if (url === '/auth/logout') { calls.push('logout'); return new Response(null, { status: 503 }); }
    return Response.json(sessionOk);
  };
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, kept, storage, now });
  backend.setRefuseWrites(true);
  button(fixture.root, 'Account').click();
  button(fixture.root, 'Sign out').click();
  button(signOutGroup(fixture.root), 'Confirm').click();
  await flow();
  assert.deepEqual(calls, ['erase', 'erase', 'logout']);
  assert.equal(fixture.root.querySelector('[role=alert]')?.textContent, messages['account.eraseFailed'].en);
  assert.equal(fixture.root.textContent?.includes('Private draft'), false);
  assert.equal(fixture.root.querySelector<HTMLElement>('.st-empty-state')?.hidden, true);
  assert.deepEqual(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY), { person, sessionEndsAt: sessionOk.expiresAt });
  shell.dispose();

  const next = { ...sessionOk, expiresAt: sessionOk.expiresAt + 60_000 };
  const restarted = await bootstrapRemoteShell(fixture.root, { ...fixture, kept, storage, now, fetchImpl: async () => Response.json(next) });
  t.after(async () => { restarted.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  assert.equal(fixture.root.querySelector('[role=alert]')?.textContent, messages['account.eraseFailed'].en);
  assert.ok(fixture.sockets.length > 0);
  const socket = fixture.sockets.at(-1)!;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'next', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'next'));
  assert.ok(openConversation(fixture.root, work.name!));
  backend.setRefuseWrites(false);
  button(fixture.root, 'Try again').click();
  await flow();
  assert.equal(fixture.root.textContent?.includes(messages['account.eraseFailed'].en), false);
  assert.equal(backend.data.texts.size, 0);
});

test('a silent kept owner read yields the online shell at one second', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const kept = openKeptStore({ installed: true, backend: createMemoryBackend(), channel: null });
  const reading = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Awaited<ReturnType<typeof kept.syncOwner>>>();
  const deadline = Promise.withResolvers<() => void>();
  kept.syncOwner = () => { reading.resolve(); return finish.promise; };
  const started = bootstrapRemoteShell(fixture.root, {
    ...fixture, fetchImpl, kept,
    schedule(delay, run) { assert.equal(delay, 1_000); deadline.resolve(run); return () => {}; },
  });
  await reading.promise;
  assert.equal(fixture.sockets.length, 0);
  (await deadline.promise)();
  const shell = await started;
  t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  assert.equal(fixture.sockets.length, 1);
  finish.resolve(null);
});

test('both session 401 paths finish clearing copies before redirecting', async (t) => {
  for (const duringSession of [false, true]) {
    const fixture = desktopFixture();
    const kept = openKeptStore({ installed: true, backend: createMemoryBackend(), channel: null });
    const clearing = Promise.withResolvers<void>();
    const cleared = Promise.withResolvers<void>();
    kept.clearCopies = () => { clearing.resolve(); return cleared.promise; };
    let status = duringSession ? 200 : 401;
    const fetchImpl: typeof fetch = async () => status === 200 ? Response.json(sessionOk) : new Response(null, { status });
    const started = bootstrapRemoteShell(fixture.root, { ...fixture, kept, fetchImpl });
    if (duringSession) {
      await started;
      status = 401;
      fixture.sockets[0].ready();
      fixture.sockets[0].handlers.close({ code: 1008 });
    }
    await clearing.promise;
    assert.deepEqual(fixture.redirects, []);
    cleared.resolve();
    const shell = await started;
    await flow();
    assert.deepEqual(fixture.redirects, ['/auth/login']);
    t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  }
});

test('a vanished workstation returns its kept text and only a successful copy removes it', async (t) => {
  const fixture = desktopFixture();
  const backend = createMemoryBackend();
  const kept = openKeptStore({ installed: true, backend, channel: null, now: () => 5_000 });
  const keptDrafts = createKeptDrafts({ kept, now: () => 5_000 });
  await keptDrafts.sync('person', 90_000);
  const digest = await sessionDigest('desk', work);
  await keptDrafts.markLeft(digest, 'Recover this text', work.name!);
  let copyAllowed = false;
  const copied: string[] = [];
  Object.defineProperty(fixture.window.navigator, 'clipboard', { value: { async writeText(text: string) {
    if (!copyAllowed) throw new Error('clipboard denied');
    copied.push(text);
  } } });

  const digestCalls = mockDigest(t);
  const app = mountRemote(fixture.root, { ...fixture, keptDrafts });
  t.after(async () => { app.dispose(); keptDrafts.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'live', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'live'));
  await flow();
  assert.equal(digestCalls.mock.callCount(), 1);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [] });
  await flow();
  assert.equal(digestCalls.mock.callCount(), 1, 'an unchanged catalogue row reuses its digest');

  socket.emit({ ...snapshotEnd(4, 'desk', 'gone'), partCount: 0, totalRows: 0, offline: true });
  await flow();
  const copy = button(fixture.root, messages['chat.takeBack'].en);
  assert.equal(backend.data.texts.size, 1);
  copy.click();
  await flow();
  assert.match(fixture.root.textContent!, /Could not copy/);
  assert.equal(backend.data.texts.size, 1);
  copyAllowed = true;
  copy.click();
  await flow();
  assert.deepEqual(copied, ['Recover this text']);
  assert.equal(backend.data.texts.size, 0);
});

test('the online shell mounts when Web Crypto is unavailable', async (t) => {
  const fixture = desktopFixture();
  const kept = openKeptStore({ installed: true, backend: createMemoryBackend(), channel: null });
  const sync = t.mock.method(kept, 'syncOwner');
  Object.defineProperty(crypto, 'subtle', { configurable: true, value: undefined });
  t.after(() => { Reflect.deleteProperty(crypto, 'subtle'); });
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, kept, fetchImpl: async () => Response.json(sessionOk) });
  t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });
  assert.equal(fixture.sockets.length, 1);
  assert.equal(sync.mock.callCount(), 0);
});

test('an aborted erase or owner sync does not commit late and a hung erase shares one deadline', async (t) => {
  const fixture = desktopFixture();
  const backend = createMemoryBackend();
  const now = () => 5_000;
  const storage = fixture.window.localStorage as unknown as Storage;
  const kept = openKeptStore({ installed: true, backend, channel: null, now, storage });
  const person = await remotePersonMark(sessionOk.tenantId, sessionOk.userId);
  const synced = await kept.syncOwner({ person, sessionEndsAt: sessionOk.expiresAt });
  const digest = await sessionDigest('desk', work);
  await kept.putText('remote-draft:' + digest, {
    digest, text: 'Stalled erase text', title: work.name, updatedAt: now(), state: 'draft', windowId: 'w1',
  }, { person, generation: synced!.generation });
  let eraseCalls = 0;
  const rawErase = kept.erase;
  kept.erase = (signal) => { eraseCalls++; return rawErase(signal); };
  const timers: { delay: number; run: () => void }[] = [];
  const schedule = (delay: number, run: () => void) => {
    const entry = { delay, run };
    timers.push(entry);
    return () => { const idx = timers.indexOf(entry); if (idx >= 0) timers.splice(idx, 1); };
  };
  const fetchImpl: typeof fetch = async (url) => url === '/auth/logout' ? new Response(null, { status: 503 }) : Response.json(sessionOk);
  const shell = await bootstrapRemoteShell(fixture.root, { ...fixture, fetchImpl, kept, storage, now, schedule });
  t.after(async () => { shell.dispose(); kept.close(); await fixture.window.happyDOM.close(); });

  const holdErase = Promise.withResolvers<void>();
  const eraseBlocker = backend.transaction(['owner'], 'readonly', () => holdErase.promise);
  button(fixture.root, 'Account').click();
  button(fixture.root, 'Sign out').click();
  button(signOutGroup(fixture.root), 'Confirm').click();
  await flow();
  assert.equal(eraseCalls, 1);
  assert.deepEqual(timers.map((item) => item.delay), [1_000]);
  timers.shift()!.run();
  await flow();
  assert.equal(timers.length, 0);
  assert.equal(eraseCalls, 1);
  holdErase.resolve();
  await eraseBlocker;
  await flow();
  assert.equal(backend.data.texts.size, 1);
  assert.equal(kept.needsErase(), true);

  const backend2 = createMemoryBackend();
  const kept2 = openKeptStore({ installed: true, backend: backend2, channel: null, now });
  const synced2 = await kept2.syncOwner({ person: 'person-a', sessionEndsAt: sessionOk.expiresAt });
  await kept2.putText('remote-draft:' + digest, {
    digest, text: 'Keep person A', title: work.name, updatedAt: now(), state: 'draft', windowId: 'w1',
  }, { person: 'person-a', generation: synced2!.generation });
  const drafts2 = createKeptDrafts({ kept: kept2, now, schedule: () => () => {} });
  t.after(() => { drafts2.dispose(); kept2.close(); });
  const holdSync = Promise.withResolvers<void>();
  const syncBlocker = backend2.transaction(['owner'], 'readonly', () => holdSync.promise);
  const abortSync = new AbortController();
  const syncing = drafts2.sync('person-b', sessionOk.expiresAt, abortSync.signal);
  abortSync.abort();
  holdSync.resolve();
  await syncBlocker;
  assert.equal(await syncing, null);
  assert.equal((backend2.data.owner.get('current') as { person: string }).person, 'person-a');
  assert.equal(backend2.data.texts.size, 1);
});

test('kept texts wait for a first list before returning and still return when the only workstation is offline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockDigest(t);
  const fixture = desktopFixture();
  const backend = createMemoryBackend();
  const kept = openKeptStore({ installed: true, backend, channel: null, now: () => 5_000 });
  const keptDrafts = createKeptDrafts({ kept, now: () => 5_000 });
  await keptDrafts.sync('person', 90_000);
  const digest = await sessionDigest('desk', work);
  await keptDrafts.markLeft(digest, 'Wait for list', work.name!);
  const app = mountRemote(fixture.root, { ...fixture, keptDrafts });
  t.after(async () => { app.dispose(); keptDrafts.dispose(); kept.close(); await fixture.window.happyDOM.close(); });

  const [socket] = fixture.sockets;
  socket.ready();
  t.mock.timers.tick(ANNOUNCE_MS);
  await flow();
  assert.equal(fixture.root.querySelectorAll('.remote-text').length, 0);

  socket.emit({ ...snapshotEnd(1, 'desk', 'gone'), partCount: 0, totalRows: 0, offline: true });
  await flow();
  assert.equal(fixture.root.querySelectorAll('.remote-text').length, 1);
  assert.ok(button(fixture.root, messages['chat.takeBack'].en));
});

test('a dismissed or copied text does not come back in the field when the session shows again', async (t) => {
  mockDigest(t);
  const row = { ...work, generation: '3', incarnation: 'inc-1', shareRevision: 'rev-1' };
  for (const mode of ['dismiss', 'copy'] as const) {
    const fixture = desktopFixture();
    const backend = createMemoryBackend();
    const kept = openKeptStore({ installed: true, backend, channel: null, now: () => 5_000 });
    const keptDrafts = createKeptDrafts({ kept, now: () => 5_000 });
    await keptDrafts.sync('person', 90_000);
    const digest = await sessionDigest('desk', row);
    await keptDrafts.markLeft(digest, 'Do not resurrect', row.name!);
    Object.defineProperty(fixture.window.navigator, 'clipboard', { value: { async writeText() {} } });
    const site = conversationSite();
    const app = mountRemote(fixture.root, { ...fixture, fetchImpl: site.fetch, keptDrafts });
    try {
      const [socket] = fixture.sockets;
      socket.ready();
      socket.emit(snapshotPart(1, 'desk', 'live', [row]));
      socket.emit(snapshotEnd(2, 'desk', 'live'));
      await flow();
      socket.emit({ ...snapshotEnd(3, 'desk', 'gone'), partCount: 0, totalRows: 0, offline: true });
      await flow();
      button(fixture.root, messages[mode === 'copy' ? 'chat.takeBack' : 'empty.dismissText'].en).click();
      await flow();
      assert.equal(backend.data.texts.size, 0);
      assert.equal(app.hasWaitingText(), false);

      socket.emit(snapshotPart(4, 'desk', 'back', [row]));
      socket.emit(snapshotEnd(5, 'desk', 'back'));
      await flow();
      openConversation(fixture.root, row.name!).click();
      socket.emit({ ...opened, generation: row.generation, incarnation: row.incarnation, shareRevision: row.shareRevision, chatViewRef: 'v'.repeat(32) });
      await flow();
      await site.say(capabilities);
      flushSync();
      assert.equal(fixture.root.querySelector<HTMLTextAreaElement>('#conversation textarea')!.value, '');
    } finally {
      app.dispose(); keptDrafts.dispose(); kept.close(); await fixture.window.happyDOM.close();
    }
  }
});
