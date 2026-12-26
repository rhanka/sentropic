import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messages } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser } from '../fixtures/live/chromium.ts';
import { pageOf, tape } from '../fixtures/ui/tape.ts';

const sessions = [
  ['claude', 'Claude', 'Relecture du menu'],
  ['codex', 'Codex', 'Isoler les tests de sauvegarde'],
  ['gemini', 'Gemini', 'Vérifier le focus du dialogue'],
  ['agy', 'Antigravity', 'Relancer la suite navigateur'],
  ['vibe', 'Vibe', 'Rejouer les tests clavier'],
  ['muse', 'Muse', 'Lire la trace de reprise'],
  ['opencode', 'OpenCode', 'Vérifier le curseur du terminal'],
] as const;
const history = tape('trace');
history.user('Vérifie la reprise après une coupure du broker.');
history.words('Le test confirme que la lecture reprend au dernier curseur reçu.');
history.done();
const fr = (key: keyof typeof messages) => messages[key].fr;

for (const theme of ['light', 'dark'] as const) {
  test(`a mixed CLI drawer explains capture in French, ${theme}`, async t => {
    const { page } = await liveBrowser(t, {}, 'fr', theme, { ...PHONE, viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(7000);
    await page.route('**/bootstrap', route => {
      const sid = new URL(route.request().url()).pathname.split('/').at(-2);
      const staticHistory = sid === 'opencode';
      const capture = {
        streamId: 'view:1', eventType: 'status', sequence: 1, data: {
          state: 'capabilities', revision: 1, readyForInput: false, ptyBytes: 'unavailable',
          literalInput: 'unavailable', completePermissionContext: 'unavailable', permissionResponse: 'unavailable',
          structuredDeltas: staticHistory ? 'installed-qualified' : 'unavailable',
          reason: staticHistory ? 'history-only' : sid === 'gemini' ? 'capture-unsupported' : 'capture-absent',
        },
      };
      const events = staticHistory ? pageOf(history.events).map((event, index) => ({ ...event, sequence: index + 1 })) : [];
      return route.fulfill({ json: { cursor: 'fixture-start', events: [capture, ...events] } });
    });
    await page.addInitScript(() => {
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (!new URL(String(input), location.href).pathname.endsWith('/stream')) return fetch(input, init);
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('event: stream_ready\ndata: {"data":{"resync":false}}\n\n'));
            init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
          },
        });
        return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
      };
    });
    await page.routeWebSocket('**/ws/v1', socket => {
      let seq = 0;
      let listed = false;
      const nodeId = 'dev-desk';
      const identity = { incarnation: 'dev-instance', generation: 3 };
      const emit = (frame: object) => socket.send(JSON.stringify({ v: 1, s: ++seq, ...frame }));
      socket.onMessage(data => {
        const { t, ch, sid } = JSON.parse(String(data));
        if (t === 'credit' && ch === 1 && !listed) {
          listed = true;
          emit({ t: 'conn.state', ch: 0, mode: 'full', control: 'active', latches: [], brokerFencePending: false,
            persisted: true, stateGeneration: '1', controlFromSiteSession: true, controlGrant: false });
          emit({ t: 'cat.snapshot.part', ch, catSeq: 1, nodeId, snapId: 'dev', part: 0,
            rows: sessions.map(([cliHost, , name]) => ({
              ...identity, sid: cliHost, cliHost, name, workStatus: 'idle', operable: true,
              workspaceId: 'ds', workspaceName: 'sent-tech-design-system',
            })) });
          emit({ t: 'cat.snapshot.end', ch, catSeq: 2, nodeId, snapId: 'dev', partCount: 1,
            totalRows: sessions.length, truncatedRows: 0 });
        } else if (t === 'term.open') {
          emit({ ...identity, t: 'term.opened', ch, sid, status: 'live', latestSeq: 0, gap: false, modePrefix: '',
            controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 }, chatViewRef: String(ch).padStart(32, 'v') });
        }
      });
    });
    await page.reload();
    const shot = async (name: string) => {
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: `/shots/phone-${name}-fr-${theme}.png`, animations: 'disabled' });
    };
    const chat = page.locator('#conversation');
    const terminal = page.locator('#terminal-panel');
    for (const [, tool, name] of sessions) {
      const row = page.getByRole('button', { name, exact: true });
      const badge = row.locator('.st-chatSessionList__agent');
      await badge.waitFor();
      assert.equal(await badge.innerText(), tool);
      const sign = row.locator('[role="img"], .st-paneSign');
      assert.equal(await sign.count(), 1, `${name} shows exactly one sign`);
      assert.equal(await sign.getAttribute('data-session-detail'), '');
      assert.equal(await sign.getAttribute('aria-label'), fr('work.idle'));
      await sign.locator('svg').waitFor({ state: 'visible' });
    }
    await shot('cli-drawer');

    const open = (name: string) => page.getByRole('button', { name: fr('pane.open') + ' ' + name, exact: true }).tap();
    await open(sessions[2][2]);
    await chat.getByText(fr('chat.capture.unsupported'), { exact: true }).waitFor();
    assert.equal(await chat.locator('p[role=status]').filter({ visible: true }).count(), 1);
    assert.equal(await chat.getByRole('textbox').count(), 0);
    assert.equal(await terminal.isVisible(), false);
    await shot('capture-indisponible');
    await page.getByRole('button', { name: fr('pane.viewWorkstation'), exact: true }).tap();
    await terminal.waitFor();
    assert.equal(await chat.isVisible(), false);

    await page.getByRole('button', { name: fr('sessions.back'), exact: true }).tap();
    await open(sessions[6][2]);
    await chat.getByText(fr('chat.capture.history'), { exact: true }).waitFor();
    await chat.getByText('Le test confirme que la lecture reprend au dernier curseur reçu.', { exact: true }).waitFor();
    assert.equal(await chat.getByRole('textbox').count(), 0);
    assert.equal(await terminal.isVisible(), false);
    await shot('capture-historique');
  });
}
