import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { mountWithTerminal } from './fixtures/ui/standalone.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { address, browserFixture, button, openConversation, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';

function openSession(t: TestContext) {
  const fixture = browserFixture();
  const app = mountWithTerminal(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  let popups = 0;
  Object.defineProperty(fixture.window, 'open', { value() { popups++; return null; } });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'snap', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'snap'));
  openConversation(fixture.root, work.name!).click();
  socket.emit(opened);
  const hint = (extra: Record<string, unknown> = {}) => socket.emit({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlFromSiteSession: true, controlGrant: false,
    latches: [], brokerFencePending: false, persisted: true, stateGeneration: '1', ...extra,
  } as never);
  const take = (again = false) => button(fixture.root, messages[again ? 'control.takeAgain' : 'control.take'].en);
  const acquires = () => socket.sent.filter(record => record.t === 'term.ctl' && record.action === 'acquire');
  const grant = (epoch: number, extra?: Record<string, unknown>) => {
    hint({ controlGrant: true, ...extra });
    socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch });
  };
  return { ...fixture, socket, hint, take, acquires, grant, popupCount: () => popups };
}

test('a projected passkey session requests one bare acquire and uses the granted epoch', t => {
  const { hint, take, acquires, grant, socket, surfaces, popupCount } = openSession(t);
  hint();
  take().click();
  take().click();
  assert.deepEqual(acquires(), [{ ...address, t: 'term.ctl', action: 'acquire' }]);
  grant(7);
  surfaces[0].callbacks.key('x');
  assert.equal(socket.sent.filter(record => record.t === 'term.in').length, 1);
  assert.equal(popupCount(), 0);
});

test('a hint without a verified site session cannot enable an acquire', t => {
  const { hint, take, acquires, popupCount } = openSession(t);
  for (const policy of [undefined, false, 'true']) {
    hint({ controlFromSiteSession: policy });
    assert.ok(take().disabled);
    take().click();
  }
  assert.deepEqual(acquires(), []);
  assert.equal(popupCount(), 0);
});

test('a legacy broker challenge ends the request without a popup or a retry', t => {
  const { hint, take, acquires, socket, root, popupCount } = openSession(t);
  hint();
  take().click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'refused-step-up-required',
    acquireChallengeId: 'ch_' + 'A'.repeat(19), startTicket: 'tk_' + 'A'.repeat(19) });
  assert.match(root.textContent!, /cannot send a message right now/);
  assert.equal(acquires().length, 1);
  assert.equal(popupCount(), 0);
  assert.equal(take().disabled, false);
});

test('grant revocation fences writes until the broker grants a fresh epoch', t => {
  const { hint, take, grant, socket, surfaces, acquires } = openSession(t);
  hint();
  take().click();
  grant(7);
  hint();
  surfaces[0].callbacks.key('x');
  assert.deepEqual(socket.sent.filter(record => record.t === 'term.in'), []);
  hint({ stateGeneration: '2', controlGrant: true });
  surfaces[0].callbacks.key('x');
  assert.deepEqual(socket.sent.filter(record => record.t === 'term.in'), []);
  take(true).click();
  grant(8, { stateGeneration: '2' });
  surfaces[0].callbacks.key('y');
  assert.equal(acquires().length, 2);
  assert.equal(socket.sent.filter(record => record.t === 'term.in').length, 1);
});

test('an expiring grant fences writes without a new hint', async t => {
  const { hint, take, grant, socket, surfaces } = openSession(t);
  hint();
  take().click();
  grant(7, { grantExpiresAtMs: Date.now() + 40 });
  await new Promise(resolve => setTimeout(resolve, 120));
  surfaces[0].callbacks.key('x');
  assert.deepEqual(socket.sent.filter(record => record.t === 'term.in'), []);
});
