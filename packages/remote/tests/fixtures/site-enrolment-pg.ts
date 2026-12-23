// The workstation's own enrolment client against the real routes, database,
// site login and trunk. Only the public host is replaced: by the test listener.
import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type pg from 'pg';
import { enrolOnSite, generateNodeKey, type SiteEnrolmentOptions } from '#cluster-mesh/enrolment-client';
import { liveRuntime } from './live/runtime.ts';
import { workstation } from './live/peers.ts';

export async function exerciseSiteEnrolment(t: TestContext, db: pg.Client, database: { app: string; writer: string }) {
  const live = await liveRuntime(t, { REMOTE_UI_DIST_DIR: resolve('src/ui/shell') }, database);
  const { config, clock, provider, publicPort, request } = live;
  const { meshId, publicOrigin, endpoint } = config.base;
  const configDir = mkdtempSync(join(tmpdir(), 'site-enrolment-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const key = generateNodeKey({ configDir });
  assert.ok(key.state === 'present');

  /** Runs the client; `decide` acts as the owner once the code is on the terminal. */
  async function enrol(decide: (post: (action: string) => Promise<Response>) => Promise<void>, change: Partial<SiteEnrolmentOptions> = {}) {
    const lines: string[] = [];
    let decided = false;
    let failure: unknown;
    const result = await enrolOnSite({
      configDir, meshId, publicOrigin, nodeId: key.nodeId, fingerprint: key.fingerprint, userId: config.ownerUserId, clientVersion: '1.0.0',
      out: line => { lines.push(line); }, ask: async () => 'yes',
      fetchImpl: (url, init) => {
        assert.ok(String(url).startsWith(publicOrigin + '/'));
        return fetch(String(url).replace(publicOrigin, 'http://127.0.0.1:' + publicPort), init);
      },
      // The first wait starts after a `pending` answer: the owner decides there.
      sleepImpl: async () => {
        assert.equal(decided, false, 'one decision ends the wait');
        decided = true;
        const shown = lines.join('\n');
        const approval = new URL(/https:\S+ceremonyRef=\S+/u.exec(shown)![0]);
        assert.equal(approval.origin, publicOrigin);
        assert.equal((await request(approval.pathname + approval.search)).status, 200, 'the owner opens the approval page');
        const body = { ceremonyRef: approval.searchParams.get('ceremonyRef')!, code: /Code\s+(\S+)/u.exec(shown)![1]! };
        // The client would report an error of this test as a lost connection.
        await decide(action => request('/api/v1/enrollment/' + action, { method: 'POST',
          body: new URLSearchParams({ ...body, ...(action.endsWith('approve') ? { service: 'remote' } : {}) }) })).catch(error => { failure = error; throw error; });
      },
      ...change,
    });
    if (failure) throw failure;
    return { result, lines };
  }

  const decision = (action: 'approve' | 'deny') => async (post: (action: string) => Promise<Response>) => {
    const view = await (await post('view')).json();
    assert.equal(view.fingerprint, key.fingerprint, 'page and terminal show the same key');
    assert.equal((await post(action)).status, 403, 'nothing is decided without the passkey');
    const start = await post('start-' + action);
    assert.equal(start.status, 303);
    // The workstation learns the decision from the site alone. The browser gate drives the
    // page itself, with the sign-in window isolated by `Cross-Origin-Opener-Policy`.
    assert.equal((await request(provider.approve(start.headers.get('location')!, clock.now()))).status, 303);
    assert.equal((await post(action)).status, 200);
  };
  const rows = async () => (await db.query(
    "select enrolment_ref, status, approval::jsonb->>'acr' as acr from remote.cme_enrolments where node_id=$1 order by approved_at", [key.nodeId])).rows;

  assert.deepEqual((await enrol(decision('deny'))).result, { status: 'denied' });
  assert.deepEqual((await enrol(async () => {}, { userId: 'somebody-else' })).result,
    { status: 'refused', reason: 'enrolment-http-400:invalid-request' });
  assert.deepEqual((await enrol(async () => {}, { ask: async () => null })).result, { status: 'cancelled' });
  assert.deepEqual(await rows(), [], 'no other ending leaves an enrolment');

  const { result, lines } = await enrol(decision('approve'));
  assert.ok(result.status === 'enrolled', JSON.stringify(result));
  assert.deepEqual(result.settings, { H2A_REMOTE_ENDPOINT: endpoint, H2A_REMOTE_MESH_ID: meshId,
    H2A_REMOTE_TENANT_ID: config.tenantId, H2A_REMOTE_ENROLMENT_REF: result.enrolmentRef });
  assert.doesNotMatch(lines.join('\n'), /PRIVATE KEY/u);
  const enrolment = { enrolment_ref: result.enrolmentRef, status: 'live', acr: 'urn:sentropic:loa:passkey-fresh' };
  assert.deepEqual(await rows(), [enrolment]);
  const { rows: [link] } = await db.query('select link_auth_expires_at as until from remote.cme_enrolments where enrolment_ref=$1', [result.enrolmentRef]);
  assert.ok(Math.abs(Date.parse(link.until) - Date.parse(result.linkUntil)) < 60_000, 'the printed end is the one of the site');

  // The printed settings open the trunk with the same key.
  const peer = { ...live, privateKey: createPrivateKey(key.privateKeyPem),
    config: { ...config, nodeId: key.nodeId, enrollmentRef: result.settings.H2A_REMOTE_ENROLMENT_REF! } };
  await workstation(t, peer, []);

  // Last, because it moves the clock of the site by ten minutes.
  assert.deepEqual((await enrol(async () => { clock.advance(600_001); })).result, { status: 'expired' });
  assert.deepEqual(await rows(), [enrolment], 'a request that expires replaces nothing');
}
