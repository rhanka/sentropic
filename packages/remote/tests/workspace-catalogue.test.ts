import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createRemoteServer } from '../src/server/remote.ts';
import { readMondayServerConfig } from '../src/main.ts';
import { readRemoteConfig } from '../src/config/startup.ts';
import { preprodConfig } from './fixtures/config/activation.ts';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { BrokerAudit, type BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker, type RemoteBrokerOptions } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserRecord, BrowserSession, BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import { receiveWindow } from '../src/ui/catalogue/transport.ts';
import { CatalogueReadModel } from '../src/catalogue/read-model.ts';
import { createClusterMeshWorkspaceVerifier } from '../src/server/workspace-verifier.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { Clock, controlled, scenario } from './fixtures/broker/scenario.ts';
import { identityClient, identityTables } from './fixtures/identity-client.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';
import { tab, workstation } from './fixtures/live/peers.ts';
import { browserFixture, button, snapshotEnd, snapshotPart } from './fixtures/ui/browser.ts';

const workspaceHeading = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button.group')].find(button => button.textContent?.trim() === label);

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

test('the list groups sessions under their verified workspace heading', async (t) => {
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
  for (const [name, workspace] of [['API fix', 'Alpha Workspace'], ['UI polish', 'Alpha Workspace'], ['Docs pass', 'Beta Workspace']]) {
    const heading = workspaceHeading(fixture.root, workspace);
    assert.ok(heading, workspace);
    const row = button(heading.closest<HTMLElement>('li[data-row]')!, name);
    assert.ok(!row.textContent!.includes(workspace), name);
  }
  assert.doesNotMatch(fixture.root.innerHTML, /spoof-alpha|ws-alpha|ws-beta/);
});

test('createRemoteServer forwards verifyWorkspace to RemoteBroker and fails closed when verifier rejects', async () => {
  const clock = new Clock();
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async (r) => { receipts.push(r); } } });
  let admitted!: Parameters<Parameters<typeof createRemoteServer>[0]['trunk']['install']>[0]['onAdmitted'];
  let browserUpgrade!: Parameters<Parameters<typeof createRemoteServer>[0]['browser']['install']>[1];
  const identity = identityClient(identityTables());
  const server = createRemoteServer({
    root: {},
    origin: 'https://remote.example.test',
    cookieName: '__Host-remote',
    clock,
    audit,
    barrierComplete: () => true,
    verifyWorkspace: createClusterMeshWorkspaceVerifier(identity),
    siteLogin: {
      mount() {},
      authorizeWebSocket: async () => ({ siteSessionId: 's1', expiresAt: 8 * 3_600_000, meshId: 'm', tenantId: 'sentropic', userId: 'owner-1' }),
    },
    browser: { install(_path, upgrade) { browserUpgrade = upgrade; } },
    trunk: { install(handler) { admitted = handler.onAdmitted.bind(handler); } },
  });
  const trunkSocket: BrokerSocket<TrunkFrame> = { write: () => true, flush: async () => {}, close: () => {} };
  const attachment = { meshId: 'm', tenantId: 'sentropic', userId: 'owner-1', enrolmentRef: 'e', nodeId: 'n1' };
  const trunk = admitted(attachment, trunkSocket, () => true)!;
  const frames: BrowserFrame[] = [];
  const browserSocket: BrokerSocket<BrowserFrame> = { write: (f) => { frames.push(f); return true; }, flush: async () => {}, close: () => {} };
  const req = new Request('https://remote.example.test/ws/v1', {
    headers: { origin: 'https://remote.example.test', cookie: '__Host-remote=abc123' },
  });
  const conn = (await browserUpgrade(req, browserSocket))!;
  conn.receive({ v: 1, t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
  trunk.receive({
    v: 1, ch: 1, s: 1, catSeq: 1, nodeId: 'n1', t: 'cat.snapshot.part', snapId: 'snap', part: 0,
    rows: [
      { sid: 'bad', operable: true, workStatus: 'idle', workspaceId: 'ws-bad', generation: 'g3', incarnation: 'i3' },
      { sid: 'no-ws', operable: true, workStatus: 'idle', generation: 'g2', incarnation: 'i2' },
      { sid: 'ok', operable: true, workStatus: 'idle', workspaceId: 'ws-1', generation: 'g1', incarnation: 'i1' },
    ],
  }, 512);
  trunk.receive({ v: 1, ch: 1, s: 2, catSeq: 2, nodeId: 'n1', t: 'cat.snapshot.end', snapId: 'snap', partCount: 1, totalRows: 3, truncatedRows: 0 }, 128);
  const deadline = Date.now() + 1_000;
  while (!frames.some((f) => f.t === 'cat.snapshot.end') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const part = frames.find((f) => f.t === 'cat.snapshot.part');
  assert.ok(part && part.t === 'cat.snapshot.part',
    JSON.stringify({ frames: frames.map((f) => f.t), receipts: receipts.map((r) => [r.event, r.count]) }));
  assert.deepEqual(part.rows.map((r) => [r.sid, r.workspaceId, r.workspaceName]), [['ok', 'ws-1', 'Core API']]);
  assert.equal(receipts.some((r) => r.event === 'catalogue-omitted' && r.count === 2), true);
  for (const [ch, sid] of [[2, 'bad'], [3, 'no-ws']] as const) {
    conn.receive({
      v: 1, t: 'term.open', ch, nodeId: 'n1', sid, mode: 'observe',
      afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
    });
  }
  const refusedDeadline = Date.now() + 1_000;
  while (
    (!frames.some((f) => f.t === 'err' && f.ch === 2 && f.code === 'not-available') ||
      !frames.some((f) => f.t === 'err' && f.ch === 3 && f.code === 'not-available')) &&
    Date.now() < refusedDeadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(frames.some((f) => f.t === 'err' && f.ch === 2 && f.code === 'not-available'), true);
  assert.equal(frames.some((f) => f.t === 'err' && f.ch === 3 && f.code === 'not-available'), true);
  await server.drain();
});

test('the retired API keys are refused at startup, with no fallback', () => {
  const pub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const readCredential = (path: string) =>
    path.endsWith('REMOTE_PINNED_NODE_PUBLIC_KEY') ? pub : randomBytes(32).toString('base64');
  const now = () => Date.parse(preprodConfig.REMOTE_V1_EXPIRES_AT) - 86_400_000;
  const base = { ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres', REMOTE_UTC_ERROR_BOUND_MS: '100' };
  assert.doesNotThrow(() => readMondayServerConfig(base, { readCredential, now }));
  for (const [key, value] of [['REMOTE_API_BASE_URL', 'https://api.example.test'], ['REMOTE_API_BEARER_TOKEN_REF', 'remote-api-token']]) {
    const refused = new RegExp(key + ' is unsupported', 'u');
    assert.throws(() => readMondayServerConfig({ ...base, [key]: value }, { readCredential, now }), refused);
    assert.throws(() => readRemoteConfig({ ...base, [key]: value }, { now: now() }), refused);
  }
});

test('a runtime without a workspace authority shows no session', async (t) => {
  const live = await liveRuntime(t, {}, undefined, { verifyWorkspace: undefined });
  await workstation(t, live, ['s1']);
  await assert.rejects(tab(t, live, 's1'), /not-available/u);
});

test('the list names a personal session by its repository, never by the person', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  const idle = { operable: true, workStatus: 'idle', cliHost: 'Claude' };
  const personal = { ...idle, workspaceId: 'personal:owner-1' };
  socket.emit(snapshotPart(1, 'studio', 'a', [
    { ...personal, sid: 's1', name: 'First', workspaceLabel: 'repo-a' },
    { ...personal, sid: 's2', name: 'Second', workspaceLabel: 'repo-b' },
    { ...idle, sid: 's3', name: 'Third', workspaceId: 'ws-1', workspaceName: 'Core API', workspaceLabel: 'spoof' },
  ]));
  socket.emit({ ...snapshotEnd(2, 'studio', 'a'), totalRows: 3 });
  const row = (name: string) => {
    const item = button(fixture.root, name);
    assert.equal(item.getAttribute('data-tool'), '0', 'the Claude mark belongs to the session');
    return Array.from(item.querySelectorAll('.st-chatSessionList__title, .st-chatSessionList__meta'))
      .map(element => element.textContent).join('');
  };
  for (const [name, workspace] of [['First', 'repo-a'], ['Second', 'repo-b'], ['Third', 'Core API']]) {
    const heading = workspaceHeading(fixture.root, workspace);
    assert.ok(heading, workspace);
    assert.ok(button(heading.closest<HTMLElement>('li[data-row]')!, name));
  }
  assert.deepEqual(['First', 'Second', 'Third'].map(row), ['First', 'Second', 'Third']);
  assert.doesNotMatch(fixture.root.innerHTML, /spoof|owner-1|personal/u);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'studio', upserts: [{ ...personal, sid: 's1', name: 'First' }], removes: [] });
  assert.equal(workspaceHeading(fixture.root, 'repo-a'), undefined);
  assert.ok(workspaceHeading(fixture.root, 'repo-b'));
  assert.equal(row('First'), 'First');
});

/** What the owner's browser receives for `rows`, and how a direct open of each one ends. */
async function shown(rows: readonly Record<string, unknown>[], options: Partial<RemoteBrokerOptions>,
  waiting?: (clock: Clock, received: readonly BrowserFrame[]) => Promise<void>) {
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async (r) => { receipts.push(r); } } });
  const clock = new Clock();
  const broker = new RemoteBroker(clock, audit, { barrierComplete: () => true, verifyWorkspace: async () => null, ...options });
  const trunkFrames: TrunkFrame[] = [];
  const attachment = { meshId: 'm', tenantId: 'sentropic', userId: 'owner-1', enrolmentRef: 'er-1', nodeId: 'n1' };
  const trunk = broker.connectTrunk(attachment, { write: (f) => { trunkFrames.push(f); return true; }, flush: async () => {}, close: () => {} }, () => true)!;
  const frames: BrowserFrame[] = [];
  const conn = broker.connectBrowser({ siteSessionId: 's', expiresAt: 8 * 3_600_000, meshId: 'm', tenantId: 'sentropic', userId: 'owner-1' },
    { write: (f) => { frames.push(f); return true; }, flush: async () => {}, close: () => {} })!;
  conn.receive({ v: 1, t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
  const full = rows.map((row, i) => ({ sid: 's' + i, operable: true, workStatus: 'idle', generation: 'g', incarnation: 'i', ...row }));
  trunk.receive({ v: 1, ch: 1, s: 1, catSeq: 1, nodeId: 'n1', t: 'cat.snapshot.part', snapId: 'a', part: 0, rows: full }, 512);
  trunk.receive({ v: 1, ch: 1, s: 2, catSeq: 2, nodeId: 'n1', t: 'cat.snapshot.end', snapId: 'a', partCount: 1, totalRows: full.length, truncatedRows: 0 }, 128);
  for (let i = 0; i < 4; i += 1) await settle();
  await waiting?.(clock, frames);
  full.forEach(({ sid }, i) => conn.receive({
    v: 1, t: 'term.open', ch: 2 + i, nodeId: 'n1', sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  }));
  await settle();
  return {
    rows: frames.flatMap((f) => (f.t === 'cat.snapshot.part' ? f.rows : [])),
    refusedOpens: frames.filter((f) => f.t === 'err' && f.code === 'not-available').length,
    opens: trunkFrames.filter((f) => f.t === 'term.open').length,
    omitted: receipts.filter((r) => r.event === 'catalogue-omitted').reduce((sum, r) => sum + r.count, 0),
  };
}

test('a session that names no workspace joins the personal workspace of its enrolment', async () => {
  const asked: unknown[] = [];
  const named: string[] = [];
  const result = await shown([{ workspaceLabel: 'repo-a' }, { workspaceLabel: 'repo-b' }, { workspaceId: 'ws-1' }], {
    verifyWorkspace: async ({ workspaceId }) => { named.push(workspaceId); return { workspaceId, name: 'Core API' }; },
    personalWorkspace: async (attachment) => { asked.push(attachment); return 'personal:owner-1'; },
  });
  assert.deepEqual(result.rows.map((r) => [r.sid, r.workspaceId, r.workspaceName, r.workspaceLabel]), [
    ['s0', 'personal:owner-1', undefined, 'repo-a'], ['s1', 'personal:owner-1', undefined, 'repo-b'], ['s2', 'ws-1', 'Core API', undefined],
  ]);
  assert.deepEqual(named, ['ws-1'], 'only a named workspace reaches the verifier');
  assert.deepEqual(asked, [{ meshId: 'm', tenantId: 'sentropic', userId: 'owner-1', enrolmentRef: 'er-1', nodeId: 'n1' }]);
  assert.deepEqual([result.opens, result.refusedOpens, result.omitted], [3, 0, 0]);
});

for (const [label, personalWorkspace] of [
  ['is refused', async () => null],
  ['fails', async () => { throw new Error('database unavailable'); }],
  ['is absent', undefined],
] as const) {
  test(`a session that names no workspace stays hidden when the personal lookup ${label}`, async () => {
    const result = await shown([{}], { personalWorkspace });
    assert.deepEqual([result.rows.length, result.opens, result.refusedOpens, result.omitted], [0, 0, 1, 1]);
  });
}

test('an unknown or malformed workspace id never falls back to the personal workspace', async () => {
  const ids = ['ws-unknown', '', ' ', 'personal:owner-1', null, 7, {}, ['ws-1']];
  let asked = 0;
  const result = await shown(ids.map((workspaceId) => ({ workspaceId })), {
    personalWorkspace: async () => { asked += 1; return 'personal:owner-1'; },
  });
  assert.equal(asked, 0);
  assert.deepEqual([result.rows.length, result.opens, result.refusedOpens, result.omitted], [0, 0, ids.length, ids.length]);
});

test('a store that never answers refuses the workspace after 2 s, and a late answer changes nothing', async () => {
  const answers: ((value: { rows: Record<string, unknown>[]; rowCount: number }) => void)[] = [];
  const silent = { query: () => new Promise<never>((resolve) => { answers.push(resolve as (typeof answers)[number]); }) };
  let personal!: (workspaceId: string) => void;
  const result = await shown([{ workspaceId: 'ws-1' }, {}], {
    verifyWorkspace: createClusterMeshWorkspaceVerifier(silent),
    personalWorkspace: () => new Promise((resolve) => { personal = resolve; }),
  }, async (clock, received) => {
    const published = () => received.some((frame) => frame.t === 'cat.snapshot.end');
    for (const step of [1_999, 1, 1_999]) {
      clock.advance(step);
      await settle();
      assert.equal(published(), false, 'each verification has its own 2 s');
    }
    clock.advance(1);
    await settle();
    assert.equal(published(), true);
    personal('personal:owner-1');
    for (const answer of answers) answer({ rows: identityTables().cm_workspaces, rowCount: 1 });
    await settle();
  });
  assert.deepEqual([result.rows.length, result.opens, result.refusedOpens, result.omitted], [0, 0, 2, 2]);
});

test('broker marks the catalogue snapshot of a dropped node as offline', { timeout: 2_000 }, async (t) => {
  const s = scenario(t);
  const { browser, node } = await controlled(s);
  // The page side of the catalogue credit: `receiveWindow` counts the wire
  // bytes of each frame it consumes and acknowledges them to the broker.
  const page = receiveWindow(1, (record: BrowserRecord) => { browser.send(record); return true; });
  page.grant();
  node.drop();
  const end = browser.socket.last('cat.snapshot.end');
  assert.equal(end.totalRows, 0);
  assert.equal(end.offline, true);
  for (const frame of [...browser.socket.frames]) {
    if (frame.t === 'cat.snapshot.part' || frame.t === 'cat.snapshot.end' || frame.t === 'cat.delta') {
      page.consumed(Buffer.byteLength(JSON.stringify(frame)));
    }
  }
  assert.equal(browser.socket.closed, undefined);
});

test('broker does not mark a node offline while its link is up and its catalogue failed', { timeout: 2_000 }, async (t) => {
  const s = scenario(t);
  const { browser, node } = await controlled(s);
  browser.credit(1);
  node.receive({ t: 'err', ch: 1, code: 'catalogue-too-large', retryable: false });
  assert.equal(node.socket.closed, undefined);
  const end = browser.socket.last('cat.snapshot.end');
  assert.equal(end.totalRows, 0);
  assert.equal(end.offline, undefined);
});
