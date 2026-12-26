import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { STEP_UP_DONE_MESSAGE } from '../src/ui/step-up/port.ts';
import { startStepUpPopup } from '../src/ui/step-up/popup.ts';
import { announceStepUpDone } from '../src/ui/step-up/done.ts';
import { assertCspCleanHtml, assertNoDomHtmlSinks, browserFixture } from './fixtures/ui/browser.ts';

const ticketA = 'tk_' + 'A'.repeat(19);
const ticketB = 'tk_' + 'B'.repeat(19);

test('should build CSP-clean passkey recovery bundles', async () => {
  const buildResult = spawnSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(buildResult.status, 0, buildResult.stderr);
  const distUi = fileURLToPath(new URL('../dist/ui/', import.meta.url));
  assert.equal(existsSync(distUi + 'step-up-return.html'), false, 'legacy return page is not bundled');
  assert.equal(existsSync(distUi + 'assets/step-up-return.js'), false, 'legacy return script is not bundled');
  assert.ok(existsSync(distUi + 'auth/step-up/blank.html'));
  assert.ok(existsSync(distUi + 'assets/step-up-popup.js'));
  assert.ok(existsSync(distUi + 'auth/step-up/done.html'));
  assert.ok(existsSync(distUi + 'assets/step-up-done.js'));

  await assertCspCleanHtml(readFileSync(distUi + 'auth/step-up/blank.html', 'utf8'), {
    scripts: ['/assets/step-up-popup.js'],
    stylesheets: ['/assets/entropic.css', '/assets/design-system.css', '/assets/base.css'],
  });
  const popupScript = readFileSync(distUi + 'assets/step-up-popup.js', 'utf8');
  assertNoDomHtmlSinks(popupScript);
  assert.doesNotMatch(popupScript, /\bstartTicket\s*[=+]/u, 'the popup never reads a ticket from a URL');
  await assertCspCleanHtml(readFileSync(distUi + 'auth/step-up/done.html', 'utf8'), {
    scripts: ['/assets/step-up-done.js'],
    stylesheets: ['/assets/entropic.css', '/assets/design-system.css', '/assets/base.css'],
  });
  const doneScript = readFileSync(distUi + 'assets/step-up-done.js', 'utf8');
  assertNoDomHtmlSinks(doneScript);
  assert.doesNotMatch(doneScript, /startTicket|acquireChallengeId|recoveryChallengeId/u, 'the done page carries no identifier');
  // The popup posts exactly one form, to /auth/step-up/start, with the single field startTicket.
  assert.match(popupScript, /\/auth\/step-up\/start/);
  assert.doesNotMatch(popupScript, /\/auth\/step-up["'`]/, 'the popup never targets /auth/step-up itself');
});

test('popup should accept exactly one checked start message, and be inert on any input or without an opener', async (t) => {
  const fixture = browserFixture();
  t.after(async () => { await fixture.window.happyDOM.close(); });
  const g = globalThis as unknown as { window?: unknown; document?: unknown };
  const prevWindow = g.window;
  const prevDocument = g.document;
  g.window = fixture.window;
  g.document = fixture.window.document;
  try {
    const status = fixture.window.document.createElement('p');
    status.id = 'step-up-blank-status';
    fixture.window.document.body.append(status);
    fixture.window.document.documentElement.lang = 'en';
    // No opener: inert, nothing starts.
    const noOpener = startStepUpPopup({ opener: null, submit: () => { throw new Error('must not submit'); } });
    assert.deepEqual(noOpener, { started: false, reason: 'no-opener' });

    assert.match(status.textContent, /Start the confirmation from the Remote tab/);
    fixture.window.document.documentElement.lang = 'fr';
    // A query string or a fragment on the blank page: inert refusal, no ceremony.
    for (const extra of [{ search: '?startTicket=' + ticketA }, { hash: '#startTicket=' + ticketA }]) {
      const inert = startStepUpPopup({ opener: {}, submit: () => { throw new Error('must not submit'); }, ...extra });
      assert.equal(inert.started, false);
      assert.equal(inert.reason, 'unexpected-input');
      assert.match(status.textContent, /aucun paramètre/);
    }

    // With an opener: exactly one message is accepted — right origin, right source, right
    // type, 22-char base64url ticket. Everything else is ignored, and a second valid
    // message after the first is refused.
    const submissions: string[] = [];
    const opener = {};
    const started = startStepUpPopup({
      opener,
      origin: 'https://remote.example',
      timeoutMs: 60_000,
      submit: (value) => { submissions.push(value); },
    });
    assert.deepEqual(started, { started: true });
    const fire = (data: unknown, origin: string, source: unknown) => fixture.window.dispatchEvent(
      new fixture.window.MessageEvent('message', { data, origin, source: source as Window }),
    );
    fire({ t: 'remote-step-up-start', startTicket: ticketA }, 'https://evil.example', opener);
    fire({ t: 'remote-step-up-start', startTicket: ticketA }, 'https://remote.example', {});
    fire({ t: 'remote-step-up-start', startTicket: 'short' }, 'https://remote.example', opener);
    fire({ t: 'remote-step-up-ready' }, 'https://remote.example', opener);
    fire('not-an-object', 'https://remote.example', opener);
    assert.equal(submissions.length, 0, 'nothing but the one valid message starts the ceremony');
    fire({ t: 'remote-step-up-start', startTicket: ticketA }, 'https://remote.example', opener);
    fire({ t: 'remote-step-up-start', startTicket: ticketB }, 'https://remote.example', opener);
    assert.deepEqual(submissions, [ticketA], 'accepted exactly once');
  } finally {
    g.window = prevWindow;
    g.document = prevDocument;
  }
});

test('the done page should post the bare wake-up on remote-step-up and close itself', async (t) => {
  const posted: unknown[] = [];
  let closed = 0;
  const channel = {
    postMessage(message: unknown) { posted.push(message); },
    close() { closed++; },
  };
  const status = { textContent: '', ownerDocument: { documentElement: { lang: 'fr' } } } as unknown as HTMLElement;
  const message = announceStepUpDone({
    createChannel: () => channel,
    closeWindow: () => { closed++; },
    statusElement: status,
  });
  assert.deepEqual(message, { type: STEP_UP_DONE_MESSAGE });
  assert.deepEqual(Object.keys(message), ['type'], 'the wake-up carries no identifier and no trust');
  assert.deepEqual(posted, [{ type: STEP_UP_DONE_MESSAGE }]);
  assert.equal(closed, 2, 'channel closed and window closed');
  assert.match(status.textContent!, /enregistrée/);
});
