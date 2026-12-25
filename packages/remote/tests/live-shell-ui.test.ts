import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { connectCommands, missingSiteValues, shellQuoted } from '../src/ui/catalogue/empty.ts';
import type { SiteConnection } from '../src/ui/catalogue/empty.ts';
import type { ConnectionState } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { AUTH_REPROBE_DELAYS_MS, bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import type { RemoteShellSessionInfo } from '../src/ui/shell/app.ts';
import { RETURN_PAUSE_MS } from '../src/ui/terminal/submission.ts';
import {
  address, assertCspCleanHtml, assertNoDomHtmlSinks, browserFixture, button, opened, snapshotEnd, snapshotPart, speak, work,
} from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';
import { flow } from './fixtures/ui/site.ts';

const sessionOk: RemoteShellSessionInfo = {
  userId: 'owner-1', email: 'owner@sent-tech.ca', tenantId: 'sentropic', expiresAt: 1_900_000_000_000,
};

const siteConnection: SiteConnection = {
  endpoint: 'wss://remote.example/trunk/v1',
  meshId: 'site-test',
  tenantId: 'tenant-test',
  enrolmentRef: 'enrol-test',
};
const connectText = [
  'h2a remote identity',
  "export H2A_REMOTE_MESH_ID='site-test'",
  "export H2A_REMOTE_TENANT_ID='tenant-test'",
  "export H2A_REMOTE_ENDPOINT='wss://remote.example/trunk/v1'",
  "export H2A_REMOTE_ENROLMENT_REF='enrol-test'",
  'h2a remote up --confirm up',
  'h2a remote status',
  "h2a remote on 'SESSION_NAME' --confirm on",
].join('\n');

function connStateFrame(
  mode: 'full' | 'restricted',
  control: 'active' | 'killed' | 'quarantined' | 'recovery-required',
  latches: readonly ('killed' | 'quarantined' | 'recovery-required')[],
  brokerFencePending = false,
  recoveryAvailable = false,
) {
  return { t: 'conn.state' as const, ch: 0 as const, mode, control, controlGrant: false, latches, recoveryAvailable, brokerFencePending, persisted: true, stateGeneration: null };
}

function makeFetch(responses: Record<string, { status: number; body?: unknown }>) {
  const calls: { url: string; method: string; credentials?: RequestCredentials }[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method, credentials: init?.credentials });
    const match = responses[`${method} ${url}`] ?? { status: 404 };
    return new Response(match.body === undefined ? null : JSON.stringify(match.body), {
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
    assert.equal(retry.disabled, true);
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
test('should keep split-pane open on desktop, update cat.delta badges in-place, and toggle on 390px mobile', async (t) => {
  const desktop = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const shell = await bootstrapRemoteShell(desktop.root, { fetchImpl, connect: desktop.connect, terminal: desktop.terminal });
  t.after(async () => { shell.dispose(); await desktop.window.happyDOM.close(); });
  const row = { ...work, cliHost: 'claude', workStatus: 'au travail' };
  desktop.sockets[0].ready();
  desktop.sockets[0].emit(snapshotPart(1, 'desk', 's1', [row]));
  desktop.sockets[0].emit(snapshotEnd(2, 'desk', 's1'));
  assert.match(desktop.root.textContent!, /sentropic/);
  const sign = () => button(desktop.root, row.name!).querySelector('[role="img"]')!.getAttribute('aria-label');
  assert.match(desktop.root.textContent!, /Build review.*Claude/s);
  assert.equal(sign(), 'session open');
  button(desktop.root, row.name!).click();
  desktop.sockets[0].emit(opened);
  const list = desktop.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!;
  assert.equal(list.hidden, false);
  assert.equal(desktop.root.querySelector<HTMLElement>('#terminal-panel')!.hidden, false);
  assert.ok(desktop.root.querySelector('[aria-current="true"]'));
  desktop.sockets[0].emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...row, workStatus: 'idle' }], removes: [] });
  assert.equal(sign(), 'idle');
  assert.equal(desktop.surfaces[0].disposed, false);
  assert.ok(desktop.root.querySelector('[aria-label="Terminal output"]'));
  const mobile = browserFixture();
  const mShell = await bootstrapRemoteShell(mobile.root, { fetchImpl, connect: mobile.connect, terminal: mobile.terminal });
  t.after(async () => { mShell.dispose(); await mobile.window.happyDOM.close(); });
  mobile.sockets[0].ready();
  mobile.sockets[0].emit(snapshotPart(1, 'desk', 'm1', [row]));
  mobile.sockets[0].emit(snapshotEnd(2, 'desk', 'm1'));
  button(mobile.root, row.name!).click();
  assert.equal(mobile.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!.hidden, true);
  button(mobile.root, 'Close terminal').click();
  assert.equal(mobile.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!.hidden, false);
});
test('should fence quick-prompt bar by control lease and send a UTF-8 line, then its return', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  fixture.sockets[0].emit(snapshotPart(1, 'desk', 'p1', [work]));
  fixture.sockets[0].emit(snapshotEnd(2, 'desk', 'p1'));
  button(fixture.root, work.name!).click();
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
    'POST /api/v1/kill': { status: 200, body: { fenced: true, persisted: true, workstationAcked: true, stateGeneration: '12' } },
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
  button(fixture.root, 'Stop all').click();
  assert.equal(calls.some((call) => call.url === '/api/v1/kill'), false);
  button(fixture.root, 'Confirm stop all').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(calls.some((call) => call.method === 'POST' && call.url === '/api/v1/kill' && call.credentials === 'same-origin'));
  // The status line is derived from the three stop facts, not an absolute claim.
  assert.match(fixture.root.textContent!, /Stop active on the server that answered\. Stop recorded\. Workstation confirmed\./);
  // The three kill facts render as separate lines.
  const facts = [...fixture.root.querySelectorAll<HTMLElement>('.remote-kill-facts p')].map((p) => p.textContent);
  assert.ok(facts.includes('Stop active on the server that answered.'));
  assert.ok(facts.includes('Stop recorded.'));
  assert.ok(facts.includes('Workstation confirmed.'));
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const distUi = fileURLToPath(new URL('../dist/ui/', import.meta.url));
  for (const file of ['index.html', 'assets/app.js', 'assets/base.css', 'assets/xterm.css']) assert.ok(existsSync(distUi + file));
  const html = readFileSync(distUi + 'index.html', 'utf8');
  await assertCspCleanHtml(html, {
    scripts: ['/assets/app.js'],
    stylesheets: ['/assets/entropic.css', '/assets/design-system.css', '/assets/xterm.css', '/assets/base.css', '/assets/chat-code.css'],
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
});
test('should keep open terminal across reconnect, send resume from last seq and reconcile remap', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({ 'GET /auth/session': { status: 200, body: sessionOk } });
  const callbacks: (() => void)[] = [];
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
    schedule(_delayMs, fn) { callbacks.push(fn); return () => {}; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  const first = fixture.sockets[0];
  first.ready();
  first.emit(snapshotPart(1, 'desk', 'r1', [work]));
  first.emit(snapshotEnd(2, 'desk', 'r1'));
  button(fixture.root, work.name!).click();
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
  const app = mountRemote(fixture.root, {
    ...fixture, autoReconnect: false,
    schedule(_delayMs, _fn) { scheduled++; return () => {}; },
    onConnectionState(state) { states.push(state); },
  });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 's1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 's1'));
  button(fixture.root, work.name!).click();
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
  button(fixture.root, work.name!).click();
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
  assert.doesNotMatch(fixture.root.textContent!, /Stop all|Sign out/);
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
    'POST /api/v1/kill': { status: 200, body: { fenced: true, persisted: true, workstationAcked: false, stateGeneration: '9' } },
  });
  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl, connect: fixture.connect, terminal: fixture.terminal,
    schedule() { return () => {}; },
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  button(fixture.root, 'Stop all').click();
  const confirmPanel = fixture.root.querySelector<HTMLElement>('[role="group"][aria-label="Confirm stop all"]')!;
  assert.equal(confirmPanel.hidden, false);

  fixture.sockets[0].handlers.close();
  assert.equal(confirmPanel.hidden, true);
  assert.equal(button(fixture.root, 'Stop all').disabled, false);
  button(fixture.root, 'Confirm stop all').click();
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
  button(fixture.root, work.name!).click();
  fixture.sockets[0].emit(opened);

  const list = fixture.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!;
  assert.equal(list.hidden, true);
  wide = true;
  for (const fn of listeners) fn();
  assert.equal(list.hidden, false);
  app.dispose();
  assert.equal(listeners.size, 0);
});

test('AppChrome switches the setup instructions and copies each confirmed workstation command separately without reconnecting', async (t) => {
  const fixture = browserFixture();
  const { root, window } = fixture;
  const { fetchImpl } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'GET /api/v1/enrollment/site-connection': { status: 200, body: siteConnection },
  });
  const shell = await bootstrapRemoteShell(root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await window.happyDOM.close(); });
  const header = root.querySelector<HTMLElement>('.st-appShell--workspace header.st-appChrome')!;
  assert.match(header.textContent!, /SentropicRemote/);
  const account = header.querySelector<HTMLElement>('#account-actions')!;
  assert.equal(account.hidden, true);
  button(header, 'Account').click();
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
  const commands = connectText;
  assert.equal(main.querySelector('.st-codeSnippet code')?.textContent, commands);
  assert.doesNotMatch(main.textContent!, /cluster enroll/);
  assert.equal(main.querySelector('.st-empty-state__title')?.textContent, 'No workstation connected.');
  assert.doesNotMatch(root.textContent!, /Waiting for sessions/);
  speak(root, 'fr');
  assert.equal(window.document.documentElement.lang, 'fr');
  assert.equal(main.querySelector('h2')?.textContent, 'Aucun poste connecté.');
  const copied: string[] = [];
  window.navigator.clipboard.writeText = async (value) => { copied.push(value); };
  button(main, 'Copier').click();
  await Promise.resolve();
  assert.deepEqual(copied, [commands]);
  assert.equal(main.querySelector('[role=status]')?.textContent, 'Commandes copiées');
  window.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  button(main, 'Copier').click();
  await Promise.resolve();
  assert.match(main.querySelector('[role=status]')!.textContent!, /manuellement/);
  assert.equal(fixture.sockets.length, 1);
  socket.emit({ ...snapshotEnd(1, 'studio', 'a'), partCount: 0, totalRows: 0 });
  assert.equal(main.querySelector('.st-codeSnippet code')?.textContent, "h2a remote on 'SESSION_NAME' --confirm on");
  assert.match(main.querySelector('.st-empty-state__message')?.textContent!, /nom natif/);
  assert.equal(main.querySelector('h2')?.textContent, 'Aucune session disponible');
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 2, nodeId: 'studio', upserts: [work], removes: [] });
  assert.equal(main.querySelector('h2')?.textContent, 'Sélectionner une session');
  button(root, work.name!).click();
  socket.emit(opened);
  assert.ok(button(main, 'Prendre le contrôle').classList.contains('st-button--primary'));
  speak(root, 'en');
  assert.equal(fixture.surfaces.length, 1);
  assert.equal(fixture.surfaces[0].disposed, false);
  assert.equal(button(main, 'Take control').disabled, false);
  assert.equal(socket.sent.filter((frame) => frame.t === 'term.open').length, 1);
});

test('should display and copy the connection commands built from the site values returned by the authenticated site', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'GET /api/v1/enrollment/site-connection': { status: 200, body: siteConnection },
  });
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  await settleProbe();
  await settleProbe();
  assert.equal(fixture.root.querySelector('.st-codeSnippet code')?.textContent, connectText);
  assert.doesNotMatch(fixture.root.textContent!, /cluster enroll/);
  const copied: string[] = [];
  fixture.window.navigator.clipboard.writeText = async (value) => { copied.push(value); };
  button(fixture.root, 'Copy').click();
  await Promise.resolve();
  assert.deepEqual(copied, [connectText]);
  await settleProbe();
  assert.equal(fixture.root.querySelector('.st-empty-state [role=status]')?.textContent, 'Commands copied');
});

test('should quote a site value so it cannot break out of the shell quotes', () => {
  assert.equal(shellQuoted("a'b$(touch pwned)`id`"), "'a'\\''b$(touch pwned)`id`'");
  assert.equal(shellQuoted('plain-value_1'), "'plain-value_1'");
  assert.equal(connectCommands({ ...siteConnection, meshId: "x'; rm -rf ~; echo '" }),
    connectText.replace("'site-test'", "'x'\\''; rm -rf ~; echo '\\'''"));
});

test('should refuse a site value with control characters and name each missing value', () => {
  assert.equal(shellQuoted('line\nbreak'), undefined);
  assert.equal(shellQuoted('tab\tvalue'), undefined);
  assert.equal(shellQuoted('a\u202eb'), undefined);
  assert.equal(shellQuoted('a\u0085b'), undefined);
  assert.equal(shellQuoted('a\u2028b'), undefined);
  assert.equal(shellQuoted(''), undefined);
  assert.equal(shellQuoted(undefined), undefined);
  assert.deepEqual(missingSiteValues(siteConnection), []);
  assert.deepEqual(missingSiteValues({ ...siteConnection, tenantId: undefined }),
    ['H2A_REMOTE_TENANT_ID']);
  assert.deepEqual(missingSiteValues({ ...siteConnection, endpoint: 'wss://x/\nbad' }),
    ['H2A_REMOTE_ENDPOINT']);
  assert.deepEqual(missingSiteValues(undefined),
    ['H2A_REMOTE_MESH_ID', 'H2A_REMOTE_TENANT_ID', 'H2A_REMOTE_ENDPOINT', 'H2A_REMOTE_ENROLMENT_REF']);
  assert.equal(connectCommands({ ...siteConnection, enrolmentRef: '' }), undefined);
});

test('should name no setting and show no command when the site connection is incomplete', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  app.setSiteConnection({ endpoint: siteConnection.endpoint, meshId: siteConnection.meshId });
  fixture.sockets[0].ready();
  const root = fixture.root;
  same(root.querySelector('.st-codeSnippet code'), null);
  assert.deepEqual([...root.querySelectorAll('button')].map(b => b.textContent ?? '').filter(name => /copy|Copier/i.test(name)), []);
  assert.match(root.querySelector('.st-empty-state__message')?.textContent!, /answer of this site is incomplete/);
  assert.doesNotMatch(root.textContent!, /H2A_/);
  assert.doesNotMatch(root.textContent!, /cluster enroll/);
  fixture.window.document.documentElement.lang = 'fr';
  app.localize();
  assert.match(root.querySelector('.st-empty-state__message')?.textContent!, /réponse de ce site est incomplète/);
});

test('should say what to do without a workstation, from the exact answer of production', async (t) => {
  const fixture = desktopFixture();
  // Production sends no enrolment reference (src/server/enrollment-routes.ts).
  const production = { endpoint: siteConnection.endpoint, meshId: siteConnection.meshId, tenantId: siteConnection.tenantId };
  const routes: Record<string, { status: number; body?: unknown }> = {
    'GET /auth/session': { status: 200, body: sessionOk },
    'GET /api/v1/enrollment/site-connection': { status: 200, body: production },
  };
  const { fetchImpl, calls } = makeFetch(routes);
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  await settleProbe();
  await settleProbe();
  const panel = fixture.root.querySelector<HTMLElement>('.st-empty-state')!;
  const reads = () => calls.filter((call) => call.url.includes('site-connection')).length;
  assert.equal(panel.querySelector('h2')!.textContent, 'No workstation connected.');
  assert.match(panel.textContent!, /Ask the person who runs this site for the enrolment command\./);
  assert.equal(panel.querySelector('code')!.textContent, 'h2a remote status');
  const copied: string[] = [];
  fixture.window.navigator.clipboard.writeText = async (value) => { copied.push(value); };
  button(panel, 'Copy').click();
  assert.deepEqual(copied, ['h2a remote status']);
  for (const value of ['H2A_', ...Object.values(production)]) assert.equal(panel.outerHTML.includes(value), false, value);

  // A failed read removes the command. The same button asks again, and keeps the focus.
  const again = button(panel, 'Check again');
  again.focus();
  routes['GET /api/v1/enrollment/site-connection'] = { status: 503 };
  again.click();
  same(panel.querySelector('code'), null);
  assert.match(panel.textContent!, /Checking workstations/);
  again.click();
  assert.equal(reads(), 3, 'a read that never ends does not hold the button');
  await settleProbe();
  assert.match(panel.textContent!, /Couldn’t check workstations\. Try again\./);
  same(fixture.root.ownerDocument.activeElement, again);
  routes['GET /api/v1/enrollment/site-connection'] = { status: 200, body: production };
  again.click();
  await settleProbe();
  await settleProbe();
  assert.equal(panel.querySelector('code')!.textContent, 'h2a remote status');
});

test('should show loading while the site values are pending and a failure message after a failed read', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  const root = fixture.root;
  assert.match(root.querySelector('.st-empty-state__message')?.textContent!, /Checking workstations/);
  same(root.querySelector('.st-codeSnippet code'), null);
  app.setSiteConnectionFailed();
  assert.match(root.querySelector('.st-empty-state__message')?.textContent!, /Couldn’t check workstations/);
  same(root.querySelector('.st-codeSnippet code'), null);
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

test('should show the failed-read message when the site connection answers 404', async (t) => {
  const fixture = desktopFixture();
  const { fetchImpl } = makeFetch({
    'GET /auth/session': { status: 200, body: sessionOk },
    'GET /api/v1/enrollment/site-connection': { status: 404 },
  });
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  await settleProbe();
  await settleProbe();
  const main = fixture.root.querySelector<HTMLElement>('main#main-panel.st-appShell__main')!;
  assert.match(main.querySelector('.st-empty-state__message')?.textContent!, /Couldn’t check workstations/);
  same(main.querySelector('.st-codeSnippet code'), null);
});

test('should show the failed-read message when the site connection fetch rejects', async (t) => {
  const fixture = desktopFixture();
  const fetchImpl = (async (input: URL | RequestInfo) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('site-connection')) throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(sessionOk), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const shell = await bootstrapRemoteShell(fixture.root, { fetchImpl, connect: fixture.connect, terminal: fixture.terminal });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  await settleProbe();
  await settleProbe();
  const main = fixture.root.querySelector<HTMLElement>('main#main-panel.st-appShell__main')!;
  assert.match(main.querySelector('.st-empty-state__message')?.textContent!, /Couldn’t check workstations/);
  same(main.querySelector('.st-codeSnippet code'), null);
});

test('should clear the copy feedback when the shown command changes', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.window.navigator.clipboard.writeText = async () => {};
  fixture.sockets[0].ready();
  app.setSiteConnection(siteConnection);
  button(fixture.root, 'Copy').click();
  await settleProbe();
  assert.equal(fixture.root.querySelector('.st-empty-state [role=status]')?.textContent, 'Commands copied');
  fixture.sockets[0].emit({ ...snapshotEnd(1, 'studio', 'a'), partCount: 0, totalRows: 0 });
  assert.equal(fixture.root.querySelector('.st-codeSnippet code')?.textContent, "h2a remote on 'SESSION_NAME' --confirm on");
  assert.equal(fixture.root.querySelector('.st-empty-state [role=status]')?.textContent, '');
});

test('should show the connection commands again when the connected workstation goes offline', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  app.setSiteConnection(siteConnection);
  fixture.sockets[0].emit(snapshotPart(1, 'studio', 'a', [work]));
  fixture.sockets[0].emit(snapshotEnd(2, 'studio', 'a'));
  assert.equal(fixture.root.querySelector('.st-empty-state__title')?.textContent, 'Select a session');
  fixture.sockets[0].emit({ ...snapshotEnd(3, 'studio', 'a2'), partCount: 0, totalRows: 0, offline: true });
  assert.equal(fixture.root.querySelector('.st-empty-state__title')?.textContent, 'No workstation connected.');
  assert.equal(fixture.root.querySelector('.st-codeSnippet code')?.textContent, connectText);
});

test('should hide the connection commands while a latch locks the site and show them again after recovery', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  app.setSiteConnection(siteConnection);
  const root = fixture.root;
  assert.equal(root.querySelector('.st-codeSnippet code')?.textContent, connectText);
  const locked = 'The site is locked. Unlock it at the top of this page first.';
  for (const [control, latches] of [
    ['recovery-required', ['recovery-required']],
    ['killed', ['killed']],
    ['quarantined', ['quarantined']],
  ] as const) {
    fixture.sockets[0].emit(connStateFrame('restricted', control, latches, false, true));
    assert.equal(root.querySelector('.st-empty-state__message')?.textContent, locked);
    same(root.querySelector('.st-codeSnippet code'), null);
    assert.deepEqual([...root.querySelectorAll('button')].map(b => b.textContent ?? '').filter(name => /copy/i.test(name)), []);
  }
  fixture.window.document.documentElement.lang = 'fr';
  app.localize();
  assert.equal(root.querySelector('.st-empty-state__message')?.textContent,
    'Le site est verrouillé. Déverrouille-le d’abord en haut de cette page.');
  same(root.querySelector('.st-codeSnippet code'), null);
  fixture.sockets[0].emit(connStateFrame('full', 'active', []));
  assert.equal(root.querySelector('.st-codeSnippet code')?.textContent, connectText);
});

test('should hide the connection commands while a latch locks the site even with a workstation connected', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  app.setSiteConnection(siteConnection);
  const root = fixture.root;
  fixture.sockets[0].emit(snapshotPart(1, 'studio', 'a', [work]));
  fixture.sockets[0].emit(snapshotEnd(2, 'studio', 'a'));
  assert.equal(root.querySelector('.st-empty-state__title')?.textContent, 'Select a session');
  fixture.sockets[0].emit(connStateFrame('restricted', 'recovery-required', ['recovery-required'], false, true));
  assert.equal(root.querySelector('.st-empty-state__message')?.textContent,
    'The site is locked. Unlock it at the top of this page first.');
  same(root.querySelector('.st-codeSnippet code'), null);
  assert.deepEqual([...root.querySelectorAll('button')].map(b => b.textContent ?? '').filter(name => /copy/i.test(name)), []);
  fixture.sockets[0].emit(connStateFrame('full', 'active', []));
  assert.equal(root.querySelector('.st-empty-state__title')?.textContent, 'Select a session');
});

test('should name the recovery button only while recovery is available', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  app.setSiteConnection(siteConnection);
  const root = fixture.root;
  assert.equal(root.querySelector('.st-codeSnippet code')?.textContent, connectText);
  const waiting = 'The site is locked. Wait for the message at the top of this page to clear.';
  const button = 'The site is locked. Unlock it at the top of this page first.';
  fixture.sockets[0].emit(connStateFrame('restricted', 'recovery-required', ['recovery-required'], true, false));
  assert.equal(root.querySelector('.st-empty-state__message')?.textContent, waiting);
  same(root.querySelector('.st-codeSnippet code'), null);
  fixture.sockets[0].emit(connStateFrame('restricted', 'recovery-required', ['recovery-required'], false, true));
  assert.equal(root.querySelector('.st-empty-state__message')?.textContent, button);
});

test('should hide the connection commands while the predecessor barrier is pending', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  app.setSiteConnection(siteConnection);
  const root = fixture.root;
  assert.equal(root.querySelector('.st-codeSnippet code')?.textContent, connectText);
  fixture.sockets[0].emit(connStateFrame('restricted', 'active', [], true));
  assert.equal(root.querySelector('.st-empty-state__message')?.textContent,
    'The site is locked. Wait for the message at the top of this page to clear.');
  same(root.querySelector('.st-codeSnippet code'), null);
  fixture.window.document.documentElement.lang = 'fr';
  app.localize();
  assert.equal(root.querySelector('.st-empty-state__message')?.textContent,
    'Le site est verrouillé. Attends que le message en haut de cette page disparaisse.');
  fixture.sockets[0].emit(connStateFrame('full', 'active', []));
  assert.equal(root.querySelector('.st-codeSnippet code')?.textContent, connectText);
});

test('should grant the catalogue credit again when a restricted connection becomes full', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  const credits = () => fixture.sockets[0].sent.filter(r => r.t === 'credit' && r.ch === 1).length;
  assert.equal(credits(), 1);
  fixture.sockets[0].emit(connStateFrame('full', 'active', []));
  assert.equal(credits(), 1, 'a first full hint grants nothing extra');
  fixture.sockets[0].emit(connStateFrame('restricted', 'recovery-required', ['recovery-required']));
  assert.equal(credits(), 1);
  fixture.sockets[0].emit(connStateFrame('full', 'active', []));
  assert.equal(credits(), 2, 'the recovery re-grants the catalogue credit');
});

test('should remove the connection commands when a later site-connection read fails', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  fixture.sockets[0].ready();
  app.setSiteConnection(siteConnection);
  const root = fixture.root;
  assert.equal(root.querySelector('.st-codeSnippet code')?.textContent, connectText);
  app.setSiteConnectionFailed();
  same(root.querySelector('.st-codeSnippet code'), null);
  assert.match(root.querySelector('.st-empty-state__message')?.textContent!, /Couldn’t check workstations/);
});
