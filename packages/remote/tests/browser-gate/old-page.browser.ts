// make test-remote-old-page builds d5e4dedd48 in isolation and serves it on today's site.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { PgControlStateStore } from '../../src/server/control-state-store.ts';
import { liveBrowser, PHONE } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';

test('d5e4dedd48: checking revoke still allows the same workstation back after the passkey', async t => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString);
  const db = new pg.Client({ connectionString });
  await db.connect();
  t.after(() => db.end());
  await db.query(readFileSync(new URL('../../deploy/sql/step-up-schema.sql', import.meta.url), 'utf8'));
  // Match the claimed generation in liveBrowser, with the real stop, link and permit SQL.
  await db.query("update remote.v1_control_state set broker_generation=1, boot_id='boot-test', run_state='running', state_generation=1");
  const controlStateStore = new PgControlStateStore({ connectionString });
  assert.ok(await controlStateStore.load());
  const { page, live, confirmPasskey } = await liveBrowser(t, { controlStateStore }, 'fr-CA', 'light', PHONE);
  const desk = await workstation(t, live, ['shell-1']);
  await page.getByRole('button', { name: /Tout arrêter/ }).click();
  await page.getByRole('checkbox', { name: /Révoquer aussi les clés/ }).check();
  const stopped = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/kill');
  await page.getByRole('button', { name: 'Confirmer l’arrêt et la révocation' }).click();
  const reply = await stopped;
  assert.deepEqual(reply.request().postDataJSON(), { revokeKey: true });
  assert.equal(reply.request().headers()['idempotency-key'], undefined);
  assert.equal(reply.status(), 200);
  const receipt = await reply.json();
  assert.deepEqual([receipt.ok, receipt.fenced, receipt.persisted, receipt.enforced], [true, true, true, true]);
  const state = async () => (await db.query('select killed, revoked_node_fingerprints from remote.v1_control_state')).rows[0];
  const stoppedState = await state();
  t.diagnostic(`stop HTTP ${reply.status()}, killed=${stoppedState.killed}, revoked fingerprints=${stoppedState.revoked_node_fingerprints.length}`);
  assert.deepEqual(stoppedState, { killed: true, revoked_node_fingerprints: [] });
  assert.equal('workstationAcked' in receipt, false);
  await desk.closed;
  assert.deepEqual(desk.all('kill'), []);

  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Réactiver (passkey)' }).click();
  const reopened = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/reactivate' && r.status() !== 202);
  await confirmPasskey(await popup);
  assert.equal((await reopened).status(), 200);
  assert.deepEqual(await state(), { killed: false, revoked_node_fingerprints: [] });
  await workstation(t, live, ['shell-1'], 'state.active');
  t.diagnostic('passkey HTTP 200, no revoked fingerprints, same workstation reached state.active');
});
