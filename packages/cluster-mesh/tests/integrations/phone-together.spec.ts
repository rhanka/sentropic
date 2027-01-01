/** Real workstation phone desk + static trunk contract against real site trunk adapter, broker and phone route. */
import { createHash, createPublicKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import { BrokerAudit, type BrokerReceipt } from '../../../remote/src/audit/broker.ts';
import { RemoteBroker } from '../../../remote/src/broker/broker.ts';
import type { BrowserFrame, BrowserSession } from '../../../remote/src/broker/protocol.ts';
import { InMemoryControlStateStore } from '../../../remote/src/server/control-state-store.ts';
import { mountPhone } from '../../../remote/src/server/phone-route.ts';
import { createTrunkAdapter } from '../../../remote/src/server/trunk-v1.ts';
import type { PhoneValue } from '../../src/trunk/index.js';
import * as presence from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { loadNodeKey } from '../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';
import { createPhoneDesk } from '../../src/workstation/local/h2a/runtime/remote-agent/phone.js';
import { readShareAllowlist } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { TrunkClient } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createWebSocketTrunkConnector } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-websocket.js';
import { pairingScope } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { nativeCatalogueSid as sid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { webauthnFixture } from '../identity/webauthn-fixture.js';
import { named, order, terminal } from '../phone/phone-desk.js';
import { epoch, pairedBox, SITE } from '../workstation/fixtures/auto-start.js';

vi.mock('#cluster-mesh/trunk', () => import('../../src/trunk/index.js'));

it('runs check, allow, list, share, undo, second browser and lost reply across both real halves', async () => {
  const box = pairedBox(), code = /code: ([A-Z2-9]{10})/.exec(await box.enable())![1]!;
  const key = loadNodeKey(box);
  if (key.state !== 'present') throw new Error(key.state);
  const publicKey = createPublicKey(key.publicKeyPem), transcript = join(box.base, 'transcript.jsonl');
  writeFileSync(transcript, 'fixture\n', { mode: 0o600 });
  const { dev, ino } = statSync(transcript);
  vi.spyOn(presence, 'listPresenceWithDiagnostics').mockReturnValue({ sessions: [named('a', 'Atlas')], diagnostics: [] } as never);
  const boot = 100_000, now = () => epoch, receipts: BrokerReceipt[] = [], closed: string[] = [];
  const clock = { now, setTimeout: () => 0, clearTimeout() {}, schedule: () => () => {} };
  const audit = new BrokerAudit({ log(r) { receipts.push(r); }, metric() {}, audit: { isReady: () => true, append: async () => {} } });
  const broker = new RemoteBroker(clock, audit, { durableAudit: true });
  const site = createTrunkAdapter({
    meshId: box.record.meshId, tenantId: box.record.tenantId, endpoint: SITE.endpoint, enrolmentRef: box.record.enrolmentRef,
    userId: 'owner', publicKey, clock, controlState: new InMemoryControlStateStore({ now }), linkQuery: true, audit,
    authority: () => ({ brokerGeneration: 1, stateGeneration: 1, bootId: 'b', trunkId: '', authorityExpiresAtMs: now() + 5_800 }),
    lookup: () => ({ publicKey, operate: true, expiresAt: epoch + 120_000 }), v1ExpiresAtMs: epoch + 120_000,
  });
  site.install({ onAdmitted: (attachment, socket, mayOperate) => broker.connectTrunk(attachment, socket, mayOperate) }, '/trunk/v1');
  const session1: BrowserSession = { siteSessionId: 'site-1', userId: 'owner', meshId: box.record.meshId,
    tenantId: box.record.tenantId, expiresAt: epoch + 3_600_000, passkeyVerified: true }, session2 = { ...session1, siteSessionId: 'site-2' };
  const b1Frames: BrowserFrame[] = [], b2Frames: BrowserFrame[] = [];
  const sock = (out: BrowserFrame[]) => ({ write: (f: BrowserFrame) => { out.push(f); return true; }, flush: async () => {}, close() {} });
  broker.connectBrowser(session1, sock(b1Frames))!.receive({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  broker.connectBrowser(session2, sock(b2Frames));
  const conn1 = b1Frames.find(f => f.t === 'conn.state')!.phone!, conn2 = b2Frames.find(f => f.t === 'conn.state')!.phone!;
  let dropNextReply = false, onDropped: (() => void) | undefined;
  const connector = createWebSocketTrunkConnector({ createSocket() {
    const events = new EventEmitter();
    let toSite!: (data: Uint8Array) => void, closeSite: (() => void) | undefined;
    const headers = { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-key': 'sample' };
    site.dial(new Request('https://example.invalid/trunk/v1', { headers }), {
      onMessage(fn) { toSite = fn; }, onClose(fn) { closeSite = fn; }, async flush() {},
      write(data) { queueMicrotask(() => events.emit('message', { data })); return true; },
      close(c) { queueMicrotask(() => events.emit('close', { code: c })); },
    });
    return {
      binaryType: '', readyState: 1, addEventListener: events.on.bind(events), removeEventListener: events.off.bind(events),
      send(data) {
        const bytes = data as Uint8Array;
        if (dropNextReply && JSON.parse(Buffer.from(bytes.subarray(4)).toString('utf8')).t === 'x-phone-result') {
          dropNextReply = false; onDropped?.(); return;
        }
        queueMicrotask(() => toSite(bytes));
      },
      close() { if (closeSite) queueMicrotask(closeSite); },
    };
  } });
  const desk = createPhoneDesk({
    ...box, origin: SITE.origin, scope: pairingScope({ ...box.record, endpoint: SITE.endpoint }), clock,
    readNativeInventory: async () => ({ complete: true, sessions: [terminal('a'), terminal('claude-c')] }),
    findConversation: async (pid: number) => ({ pid, procStart: '1', sessionId: 'conv-1', cwd: box.root, transcript: { path: transcript, dev, ino }, status: 'idle' }),
    revoked: () => false, serving: () => true, bootNowMs: () => boot, revokeSession: id => closed.push(id),
  });
  const client = new TrunkClient({
    ...box, connector, clock, random: () => 0.5, automatic: { selected: () => true, bootDeadline: 1e9 }, phone: desk,
    enrolment: { meshId: box.record.meshId, tenantId: box.record.tenantId, endpoint: SITE.endpoint, enrolmentRef: box.record.enrolmentRef, nodeId: box.nodeId },
    authorityStore: { ...box, readBootMs: () => boot }, nodeKeyOptions: box, contract: createStaticTrunkContractProvider(),
    catalogue: { startWatch(emit) { emit({ rows: [], truncatedRows: 0 }); }, stopWatch() {}, applyRevokedInstances() {}, setInstanceStatus() {} },
    qualifiedClockSources: { bootTimeMs: () => boot, utcMs: now, utcErrorBoundMs: () => 10 },
  });
  expect(client.start().ok).toBe(true);
  onTestFinished(() => client.stop());
  await vi.waitFor(() => expect(b1Frames.some(f => f.t === 'cat.snapshot.end')).toBe(true));

  const app = new Hono();
  mountPhone(app, { origin: SITE.origin, phone: broker.phone.bind(broker),
    verifyOwnerSession: async req => req.headers.get('cookie') === 'sid=site-2' ? session2 : session1 });
  const post = async (connection: string, body: object, who: 'site-1' | 'site-2' = 'site-1') => {
    const res = await app.request(`${SITE.origin}/api/v1/phone`, { method: 'POST', body: JSON.stringify(body),
      headers: { Origin: SITE.origin, 'Content-Type': 'application/json', Cookie: `sid=${who}`, 'X-Remote-Connection': connection, 'X-Remote-Node': box.nodeId } });
    expect([res.headers.get('Sentropic-Phone'), res.headers.get('Cache-Control')]).toEqual(['1', 'no-store']);
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };
  const device = webauthnFixture('phone-together'), rp = new URL(SITE.origin).hostname;
  const signShare = (list: PhoneValue<'list'>, pick: string, counter: number) => {
    const { id, response } = device.assertion(createHash('sha256').update(order(list, pick)).digest('base64url'), counter, true, rp, SITE.origin);
    return { op: 'share', args: { nonce: list.nonce, pick, id, client: response.clientDataJSON, auth: response.authenticatorData, signature: response.signature, user: null } };
  };
  const disk = () => { const r = readShareAllowlist(box); if (!r.ok) throw new Error(r.message); return r.file.entries.map(e => [e.sid, e.shareRevision]); };
  const ok = <T>(res: { status: number; json: Record<string, unknown> }) => { expect(res.status).toBe(200); return res.json.value as T; };

  expect(await post(conn1, { op: 'check', args: {} })).toEqual({ status: 200, json: { value: { allowed: false } } });
  const { nonce: regNonce } = ok<PhoneValue<'begin'>>(await post(conn1, { op: 'begin', args: { code } }));
  const reg = device.registration(regNonce, rp, SITE.origin);
  const { fingerprint } = ok<PhoneValue<'allow'>>(await post(conn1, { op: 'allow', args: { nonce: regNonce, id: reg.id, client: reg.response.clientDataJSON, attestation: reg.response.attestationObject } }));
  expect(await post(conn1, { op: 'check', args: {} })).toEqual({ status: 200, json: { value: { allowed: true, fingerprint } } });
  const listed = ok<PhoneValue<'list'>>(await post(conn1, { op: 'list', args: {} }));
  expect(listed.rows.map(row => row[0])).toEqual([sid('a'), sid('claude-c')].sort());
  const { grants } = ok<PhoneValue<'share'>>(await post(conn1, signShare(listed, 'all', 1)));
  expect(grants.map(([id]) => id)).toEqual([sid('a'), sid('claude-c')].sort());
  expect(disk()).toEqual(grants);
  expect(await post(conn1, { op: 'undo', args: { grants } })).toEqual({ status: 200, json: { value: { removed: 2 } } });
  expect([disk(), closed.sort()]).toEqual([[], [sid('a'), sid('claude-c')].sort()]);

  // Second browser: both list, first shares one individually, second sees changed.
  const list1 = ok<PhoneValue<'list'>>(await post(conn1, { op: 'list', args: {} }));
  const list2 = ok<PhoneValue<'list'>>(await post(conn2, { op: 'list', args: {} }, 'site-2'));
  expect(list1.rows.every(row => row[5] === false)).toBe(true);
  const { grants: grants2 } = ok<PhoneValue<'share'>>(await post(conn1, signShare(list1, sid('a'), 2)));
  expect(await post(conn2, signShare(list2, sid('a'), 3), 'site-2')).toEqual({ status: 409, json: { code: 'changed' } });

  // Lost reply: workstation withdraws on disk, wire drops its reply, second browser sees busy, first sees uncertain.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const dropped = Promise.withResolvers<void>();
    dropNextReply = true; onDropped = () => dropped.resolve();
    const lost = post(conn1, { op: 'undo', args: { grants: grants2 } });
    await dropped.promise;
    expect(disk()).toEqual([]);
    expect(await post(conn2, { op: 'check', args: {} }, 'site-2')).toEqual({ status: 409, json: { code: 'busy' } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await lost).toEqual({ status: 504, json: { code: 'uncertain' } });
    expect(receipts.filter(r => r.event === 'phone-outcome').at(-1)?.outcome).toBe('uncertain');
  } finally { vi.useRealTimers(); }
});
