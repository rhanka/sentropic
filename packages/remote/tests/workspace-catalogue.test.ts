import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createRemoteServer } from '../src/server/remote.ts';
import { createMondayRemoteRuntime, readMondayServerConfig } from '../src/main.ts';
import { credentialDirectory, credentialFile, readRemoteConfig } from '../src/config/startup.ts';
import { preprodConfig } from './fixtures/config/activation.ts';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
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

test('createRemoteServer forwards verifyWorkspace to RemoteBroker and fails closed when verifier rejects', async () => {
  const clock = new Clock();
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async (r) => { receipts.push(r); } } });
  let admitted!: Parameters<Parameters<typeof createRemoteServer>[0]['trunk']['install']>[0]['onAdmitted'];
  let browserUpgrade!: Parameters<Parameters<typeof createRemoteServer>[0]['browser']['install']>[1];
  const seenAuth: string[] = [];
  const seenPaths: string[] = [];
  const api = createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? '');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    seenPaths.push(url.pathname);
    if (url.pathname === '/api/v1/workspaces/ws-ok/remote-verify' &&
        url.searchParams.get('principalId') === 'owner-1' &&
        url.searchParams.get('tenantId') === 'sentropic') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ workspaceId: 'ws-ok', name: 'Verified WS' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  try {
    const port = (api.address() as AddressInfo).port;
    const server = createRemoteServer({
      root: {},
      origin: 'https://remote.example.test',
      cookieName: '__Host-remote',
      clock,
      audit,
      barrierComplete: () => true,
      verifyWorkspace: createApiWorkspaceVerifier({ apiBaseUrl: `http://127.0.0.1:${port}`, bearerToken: () => 'svc-secret' }),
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
        { sid: 'ok', operable: true, workStatus: 'idle', workspaceId: 'ws-ok', generation: 'g1', incarnation: 'i1' },
      ],
    }, 512);
    trunk.receive({ v: 1, ch: 1, s: 2, catSeq: 2, nodeId: 'n1', t: 'cat.snapshot.end', snapId: 'snap', partCount: 1, totalRows: 3, truncatedRows: 0 }, 128);
    const deadline = Date.now() + 1_000;
    while (!frames.some((f) => f.t === 'cat.snapshot.end') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const part = frames.find((f) => f.t === 'cat.snapshot.part');
    assert.ok(part && part.t === 'cat.snapshot.part',
      JSON.stringify({ frames: frames.map((f) => f.t), seenAuth, receipts: receipts.map((r) => [r.event, r.count]) }));
    assert.deepEqual(part.rows.map((r) => [r.sid, r.workspaceId, r.workspaceName]), [['ok', 'ws-ok', 'Verified WS']]);
    assert.deepEqual([...new Set(seenPaths)].sort(), [
      '/api/v1/workspaces/ws-bad/remote-verify',
      '/api/v1/workspaces/ws-ok/remote-verify',
    ]);
    assert.equal(seenAuth.length > 0 && seenAuth.every((header) => header === 'Bearer svc-secret'), true);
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
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()));
  }
});

test('readMondayServerConfig validates split issuer/resource config, unauthenticated opt-in, and rejects legacy bearer', () => {
  const pub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const readCredential = (path: string) =>
    path.endsWith('REMOTE_PINNED_NODE_PUBLIC_KEY') ? pub : randomBytes(32).toString('base64');
  const now = () => Date.parse(preprodConfig.REMOTE_V1_EXPIRES_AT) - 86_400_000;
  const base = { ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres', REMOTE_UTC_ERROR_BOUND_MS: '100' };
  const splitCreds = {
    REMOTE_API_BASE_URL: 'https://preprod.sentropic.sent-tech.ca',
    REMOTE_API_CLIENT_ID: 'remote-preprod',
    REMOTE_API_CLIENT_SECRET_REF: 'remote-api-client',
    REMOTE_API_ISSUER_URL: 'https://preprod.auth.sent-tech.ca',
    REMOTE_API_RESOURCE_URI: 'https://preprod.sentropic.sent-tech.ca',
  };
  const ok = readMondayServerConfig(
    { ...base, ...splitCreds, REMOTE_API_TOKEN_ENDPOINT: 'https://preprod.auth.sent-tech.ca/api/v1/auth/oauth/token' },
    { readCredential, now },
  );
  assert.equal(ok.apiBaseUrl, 'https://preprod.sentropic.sent-tech.ca');
  assert.equal(ok.apiClientId, 'remote-preprod');
  assert.equal(ok.apiClientSecretRef, 'remote-api-client');
  assert.equal(ok.apiIssuerUrl, 'https://preprod.auth.sent-tech.ca');
  assert.equal(ok.apiResourceUri, 'https://preprod.sentropic.sent-tech.ca');
  assert.equal(ok.apiTokenEndpoint, 'https://preprod.auth.sent-tech.ca/api/v1/auth/oauth/token');
  const gate = readMondayServerConfig(
    { ...base, REMOTE_API_BASE_URL: 'http://127.0.0.1:7443', REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY: 'true' },
    { readCredential, now },
  );
  assert.equal(gate.apiAllowUnauthenticatedVerify, true);
  assert.throws(() => readMondayServerConfig({ ...base, REMOTE_API_BASE_URL: 'ftp://bad.test' }, { readCredential, now }),
    /REMOTE_API_BASE_URL/u);
  assert.throws(() => readMondayServerConfig({ ...base, REMOTE_API_BASE_URL: 'https://api.example.test' }, { readCredential, now }),
    /REMOTE_API_CLIENT_ID/u);
  assert.throws(() => readMondayServerConfig({ ...base, REMOTE_API_BASE_URL: 'https://api.example.test', REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY: 'false' }, { readCredential, now }),
    /REMOTE_API_CLIENT_ID/u);
  assert.throws(() => readMondayServerConfig({ ...base, REMOTE_API_BASE_URL: 'https://api.example.test', REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY: 'yes' }, { readCredential, now }),
    /REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY/u);
  assert.throws(() => readMondayServerConfig({ ...base, REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY: 'true' }, { readCredential, now }),
    /REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY: 'true' }, { readCredential, now }),
    /REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_BASE_URL: undefined }, { readCredential, now }),
    /REMOTE_API_BASE_URL/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_CLIENT_SECRET_REF: undefined }, { readCredential, now }),
    /REMOTE_API_CLIENT_SECRET_REF/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_CLIENT_ID: undefined }, { readCredential, now }),
    /REMOTE_API_CLIENT_ID/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_ISSUER_URL: undefined }, { readCredential, now }),
    /REMOTE_API_ISSUER_URL/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_RESOURCE_URI: undefined }, { readCredential, now }),
    /REMOTE_API_RESOURCE_URI/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_ISSUER_URL: 'ftp://bad.test' }, { readCredential, now }),
    /REMOTE_API_ISSUER_URL/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_RESOURCE_URI: 'ftp://bad.test' }, { readCredential, now }),
    /REMOTE_API_RESOURCE_URI/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_TOKEN_ENDPOINT: 'ftp://bad.test/token' }, { readCredential, now }),
    /REMOTE_API_TOKEN_ENDPOINT/u);
  assert.throws(() => readMondayServerConfig({ ...base, ...splitCreds, REMOTE_API_TOKEN_ENDPOINT: 'https://preprod.sentropic.sent-tech.ca/api/v1/oauth/token' }, { readCredential, now }),
    /REMOTE_API_TOKEN_ENDPOINT/u);
  assert.throws(() => readMondayServerConfig({ ...base, REMOTE_API_BASE_URL: 'https://api.example.test', REMOTE_API_TOKEN_ENDPOINT: 'https://auth.example.test/token' }, { readCredential, now }),
    /REMOTE_API_CLIENT_ID/u);
  assert.throws(() => readMondayServerConfig({ ...base, REMOTE_API_BASE_URL: 'https://api.example.test', REMOTE_API_BEARER_TOKEN_REF: 'remote-api-token' }, { readCredential, now }),
    /REMOTE_API_BEARER_TOKEN_REF/u);
});

test('REMOTE_API_CLIENT_SECRET_REF resolves via credentialFile (env key, never Secret name)', async () => {
  assert.equal(
    credentialFile('REMOTE_API_CLIENT_SECRET_REF'),
    credentialDirectory + '/REMOTE_API_CLIENT_SECRET',
  );
  const pub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const baseValues: Record<string, string> = {
    REMOTE_OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'),
    REMOTE_SESSION_KEY: randomBytes(32).toString('base64'),
    REMOTE_REFRESH_NONCE_KEY: randomBytes(32).toString('base64'),
    REMOTE_DB_URL: 'postgres://remote_app@127.0.0.1:1/remote',
    REMOTE_AUDIT_DB_URL: 'postgres://remote_audit_writer@127.0.0.1:1/remote',
    REMOTE_PINNED_NODE_PUBLIC_KEY: pub,
  };
  const now = () => Date.parse(preprodConfig.REMOTE_V1_EXPIRES_AT) - 86_400_000;
  const env = {
    ...preprodConfig,
    REMOTE_AUDIT_BACKEND: 'postgres',
    REMOTE_UTC_ERROR_BOUND_MS: '100',
    REMOTE_API_BASE_URL: 'https://api.example.test',
    REMOTE_API_CLIENT_ID: 'remote-preprod',
    REMOTE_API_CLIENT_SECRET_REF: 'shared-api-secret',
    REMOTE_API_ISSUER_URL: 'https://auth.example.test',
    REMOTE_API_RESOURCE_URI: 'https://api.example.test',
  };
  assert.equal(
    readRemoteConfig({ ...preprodConfig, REMOTE_API_CLIENT_SECRET_REF: 'shared-api-secret' }).secretRefs.REMOTE_API_CLIENT_SECRET_REF,
    'shared-api-secret',
  );
  assert.throws(
    () => readRemoteConfig({ ...preprodConfig, REMOTE_API_CLIENT_SECRET_REF: 'Bad_Ref' }),
    /REMOTE_API_CLIENT_SECRET_REF/u,
  );
  const canonicalFiles = new Map([
    ...Object.entries(baseValues).map(([k, v]) => [credentialDirectory + '/' + k, v] as const),
    [credentialFile('REMOTE_API_CLIENT_SECRET_REF'), 'svc-client-secret-value'] as const,
  ]);
  const readPaths: string[] = [];
  const canonicalReader = (path: string) => {
    const value = canonicalFiles.get(path);
    if (value === undefined) throw Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' });
    readPaths.push(path);
    return value;
  };
  const clock = new Clock();
  clock.advance(now());
  const config = readMondayServerConfig(env, { readCredential: canonicalReader, now });
  const runtime = createMondayRemoteRuntime(config, {
    readCredential: canonicalReader,
    clock,
    useLiveAuth: true,
    host: '127.0.0.1',
    log: () => {},
  });
  await runtime.stop();
  assert.equal(readPaths.includes(credentialDirectory + '/REMOTE_API_CLIENT_SECRET'), true);
  assert.equal(readPaths.includes(credentialDirectory + '/shared-api-secret'), false);

  const secretNamedFiles = new Map([
    ...Object.entries(baseValues).map(([k, v]) => [credentialDirectory + '/' + k, v] as const),
    [credentialDirectory + '/shared-api-secret', 'svc-client-secret-value'] as const,
  ]);
  const secretNamedReader = (path: string) => {
    const value = secretNamedFiles.get(path);
    if (value === undefined) throw Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' });
    return value;
  };
  assert.throws(
    () => createMondayRemoteRuntime(config, {
      readCredential: secretNamedReader,
      clock,
      useLiveAuth: true,
      host: '127.0.0.1',
      log: () => {},
    }),
    /REMOTE_API_CLIENT_SECRET/u,
  );
});
