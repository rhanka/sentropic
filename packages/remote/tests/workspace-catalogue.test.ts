import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { BrokerAudit, type BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserSession, BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import { CatalogueReadModel } from '../src/catalogue/read-model.ts';
import { createApiWorkspaceVerifier } from '../src/server/workspace-verifier.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { browserFixture, snapshotEnd, snapshotPart } from './fixtures/ui/browser.ts';

test('CatalogueReadModel copies workspaceId and ignores workstation workspaceName', () => {
  const model = new CatalogueReadModel();
  let link!: ReturnType<Parameters<Parameters<CatalogueReadModel['installTrunk']>[0]['install']>[0]['onAdmitted']>;
  const attachment = { meshId: 'm', tenantId: 't', userId: 'u', enrolmentRef: 'e', nodeId: 'n1' };
  model.installTrunk({ install(server) { link = server.onAdmitted(attachment); } });
  const row = {
    sid: 's1', operable: true, workStatus: 'idle', workspaceId: 'ws-1', workspaceName: 'Spoofed', workspaceLabel: 'local-label',
  };
  const part = { v: 1 as const, ch: 1 as const, s: 1, catSeq: 1, nodeId: 'n1', t: 'cat.snapshot.part' as const, snapId: 'a', part: 0, rows: [row] };
  const end = { v: 1 as const, ch: 1 as const, s: 2, catSeq: 2, nodeId: 'n1', t: 'cat.snapshot.end' as const, snapId: 'a', partCount: 1, totalRows: 1, truncatedRows: 0 };
  assert.equal(link.receive(part, 128).kind, 'staged');
  assert.equal(link.receive(end, 64).kind, 'published');
  const stored = model.read(attachment)!.rows[0];
  assert.equal(stored.workspaceId, 'ws-1');
  assert.equal(stored.workspaceName, undefined);
});

test('createApiWorkspaceVerifier checks binding strictly and fails closed on errors', async () => {
  const seen: string[] = [];
  const verifier = createApiWorkspaceVerifier({
    apiBaseUrl: 'https://api.example.test',
    bearerToken: () => 'svc-token',
    fetchImpl: async (input, init) => {
      seen.push(String(input));
      assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer svc-token');
      const url = new URL(String(input));
      if (url.pathname.includes('ws-good')) return Response.json({ workspaceId: 'ws-good', name: 'Core API' });
      if (url.pathname.includes('ws-mismatch')) return Response.json({ workspaceId: 'ws-other', name: 'Evil' });
      if (url.pathname.includes('ws-throw')) throw new Error('network');
      return new Response(null, { status: 403 });
    },
  });
  assert.deepEqual(await verifier({ userId: 'u1', tenantId: 't1', workspaceId: 'ws-good' }), { workspaceId: 'ws-good', name: 'Core API' });
  assert.equal(await verifier({ userId: 'u1', tenantId: 't1', workspaceId: 'ws-mismatch' }), null);
  assert.equal(await verifier({ userId: 'u1', tenantId: 't1', workspaceId: 'ws-denied' }), null);
  assert.equal(await verifier({ userId: 'u1', tenantId: 't1', workspaceId: 'ws-throw' }), null);
  assert.match(seen[0], /\/api\/v1\/workspaces\/ws-good\/remote-verify\?principalId=u1&tenantId=t1$/u);
});

test('broker verifies row workspaceId, omits unauthorized rows, audits refusals and blocks direct open', async () => {
  const clock = new Clock();
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async (r) => { receipts.push(r); } } });
  const directory: Record<string, { workspaceId: string; name: string }> = {
    'ws-alpha': { workspaceId: 'ws-alpha', name: 'Alpha Workspace' },
    'ws-beta': { workspaceId: 'ws-beta', name: 'Beta Workspace' },
  };
  const broker = new RemoteBroker(clock, audit, {
    barrierComplete: () => true,
    verifyWorkspace: async ({ userId, tenantId, workspaceId }) => {
      if (userId !== 'owner-1' || tenantId !== 'sentropic') return null;
      return directory[workspaceId] ?? null;
    },
  });
  const trunkFrames: TrunkFrame[] = [];
  const trunkSocket: BrokerSocket<TrunkFrame> = { write: (f) => { trunkFrames.push(f); return true; }, flush: async () => {}, close: () => {} };
  const attachment = { meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1', enrolmentRef: 'er-1', nodeId: 'ws-1' };
  const trunk = broker.connectTrunk(attachment, trunkSocket, () => true)!;
  const frames: BrowserFrame[] = [];
  const browserSocket: BrokerSocket<BrowserFrame> = { write: (f) => { frames.push(f); return true; }, flush: async () => {}, close: () => {} };
  const session: BrowserSession = { siteSessionId: 'site-1', expiresAt: 8 * 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1' };
  const conn = broker.connectBrowser(session, browserSocket)!;
  conn.receive({ v: 1, t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
  const rows = [
    { sid: 's1', operable: true, workStatus: 'working', cliHost: 'Claude', name: 'Task A', workspaceId: 'ws-alpha', workspaceLabel: 'spoof-alpha', generation: 'g1', incarnation: 'i1' },
    { sid: 's2', operable: true, workStatus: 'idle', cliHost: 'Claude', name: 'Task B', workspaceId: 'ws-beta', generation: 'g2', incarnation: 'i2' },
    { sid: 's3', operable: true, workStatus: 'idle', cliHost: 'Claude', name: 'Unlinked', generation: 'g3', incarnation: 'i3' },
    { sid: 's4', operable: true, workStatus: 'idle', cliHost: 'Claude', name: 'Foreign', workspaceId: 'ws-foreign', generation: 'g4', incarnation: 'i4' },
  ];
  trunk.receive({ v: 1, ch: 1, s: 1, catSeq: 1, nodeId: 'ws-1', t: 'cat.snapshot.part', snapId: 'r1', part: 0, rows }, 512);
  trunk.receive({ v: 1, ch: 1, s: 2, catSeq: 2, nodeId: 'ws-1', t: 'cat.snapshot.end', snapId: 'r1', partCount: 1, totalRows: 4, truncatedRows: 0 }, 128);
  await settle();
  await settle();
  const part = frames.find((f) => f.t === 'cat.snapshot.part');
  assert.ok(part && part.t === 'cat.snapshot.part');
  assert.deepEqual(part.rows.map((r) => [r.sid, r.workspaceId, r.workspaceName]), [
    ['s1', 'ws-alpha', 'Alpha Workspace'],
    ['s2', 'ws-beta', 'Beta Workspace'],
  ]);
  const end = frames.find((f) => f.t === 'cat.snapshot.end');
  assert.ok(end && end.t === 'cat.snapshot.end' && end.truncatedRows === 2);
  assert.equal(receipts.some((r) => r.event === 'catalogue-omitted' && r.count === 2), true);
  // Unverified rows must also fail closed on direct term.open.
  conn.receive({
    v: 1, t: 'term.open', ch: 2, nodeId: 'ws-1', sid: 's4', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  await settle();
  assert.equal(frames.some((f) => f.t === 'err' && f.ch === 2 && f.code === 'not-available'), true);
});

test('catalogue UI groups sessions across multiple verified Sentropic workspaces', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  const rows = [
    { sid: 's1', operable: true, workStatus: 'working', cliHost: 'Claude', name: 'API fix', workspaceId: 'ws-alpha', workspaceName: 'Alpha Workspace', workspaceLabel: 'spoof-alpha' },
    { sid: 's2', operable: true, workStatus: 'idle', cliHost: 'Claude', name: 'UI polish', workspaceId: 'ws-alpha', workspaceName: 'Alpha Workspace' },
    { sid: 's3', operable: true, workStatus: 'idle', cliHost: 'Claude', name: 'Docs pass', workspaceId: 'ws-beta', workspaceName: 'Beta Workspace' },
  ];
  socket.emit(snapshotPart(1, 'studio', 'snap-1', rows));
  socket.emit({ ...snapshotEnd(2, 'studio', 'snap-1'), totalRows: 3 });
  const groups = [...fixture.root.querySelectorAll<HTMLElement>('.st-navGroup')];
  assert.equal(groups.length, 2);
  assert.equal(groups[0].dataset.workspaceId, 'ws-alpha');
  assert.equal(groups[1].dataset.workspaceId, 'ws-beta');
  assert.match(groups[0].textContent!, /Alpha Workspace2API fix.*UI polish/s);
  assert.match(groups[1].textContent!, /Beta Workspace1Docs pass/s);
  assert.doesNotMatch(fixture.root.textContent!, /spoof-alpha/);
});
