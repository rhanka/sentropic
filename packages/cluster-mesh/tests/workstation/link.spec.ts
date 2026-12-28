import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import { isConversationAllowed } from '../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import * as local from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createRemoteUpNativeEffects } from '../../src/workstation/local/h2a/runtime/remote-agent/up-native-effects.js';
import { createRemoteUpRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { Broker, until } from './conversation/broker.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import {
  createCatalogueProjector,
  createStaticTrunkContractProvider,
  createWorkstationLink,
  linkStatusFilePath,
  nativeCatalogueSid,
  planCatalogueUpdate,
  readLinkStatusFile,
  readShareAllowlist,
  registerNativeInventoryReader,
  registerPresenceReader,
  writeLinkStatusFile,
  type WorkstationLinkConnection,
} from '../../src/workstation/link/index.js';
import { createCatalogueProjector as localProjector } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { createStaticTrunkContractProvider as localContract } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';

const tempDirs: string[] = [];
afterEach(() => {
  registerPresenceReader(() => ({ sessions: [] }));
  registerNativeInventoryReader(null);
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cm-link-'));
  tempDirs.push(dir);
  return dir;
}

async function catalogueRunner(ids: string[]) {
  const box = createRemoteAgentSandbox();
  const broker = new Broker();
  const sessions = ids.map(id => ({
    id, generation: 'g1', incarnation: 'i1', status: 'running' as const, socketPath: '/' + id,
    cols: 80, rows: 24, holderKind: 'none' as const, controllerEpoch: 0, latestSeq: 0, exit: null, stopSignal: null, controlled: false,
  }));
  const catalogue = localProjector({ ...box, readPresences: () => [],
    readNativeInventory: async () => ({ complete: true, sessions }) });
  const effects = createRemoteUpNativeEffects({ ...box, scope: box.root, catalogue, bridge: {
    connectNativeClient: async () => { throw new Error('no terminal in catalogue tests'); },
  } });
  // The RA pump passes excludeSids to its contract; only the RA contract
  // (the production pairing in cli-up-runner.ts) implements it. The link
  // copy above predates it and its provider type has no such field.
  const runner = createRemoteUpRunner({ ...box, catalogue, terminalConsumer: effects.terminalConsumer,
    connector: { open: (_, handlers) => broker.open(handlers) }, contract: localContract(),
    clockSampler: { sample: async () => ({ ok: false, reason: 'clock-unqualified' }) } });
  // A fresh non-automatic runner revokes every earlier opt-in at start
  // (up-runner.ts), so the grants must be made after it, as in broker.ts shared().
  expect(runner.start().ok).toBe(true);
  await until(() => runner.client?.getState() === 'ready');
  for (const id of ids) {
    const grant = local.setShareOptIn({ ...box, sid: nativeCatalogueSid(id), hostGeneration: 'g1', incarnation: 'i1' });
    if (!grant.ok) throw new Error(grant.message);
  }
  return { box, broker, catalogue, dispose: () => { runner.stop(); effects.dispose(); box.dispose(); } };
}

describe('workstation/link node adapter over createTrunkLinkOwner', () => {
  it('keeps sibling catalogue revisions and live output when one session grants history', async () => {
    const box = createRemoteAgentSandbox();
    const broker = new Broker();
    const sessions = ['terminal', 'live', 'history'].map(id => ({
      id, generation: 'g1', incarnation: 'i1', status: 'running' as const, socketPath: '/' + id,
      cols: 80, rows: 24, holderKind: 'none' as const, controllerEpoch: 0, latestSeq: 0, exit: null, stopSignal: null, controlled: false,
    }));
    const catalogue = createCatalogueProjector({ ...box, readPresences: () => [],
      readNativeInventory: async () => ({ complete: true, sessions }) });
    const effects = createRemoteUpNativeEffects({ ...box, scope: box.root, catalogue, bridge: {
      connectNativeClient: async path => {
        const state = sessions.find(s => s.socketPath === path)!;
        return { attachObserver: async () => ({ ...state, role: 'observer' }), state: async () => state,
          readOutput: async (_, after) => ({ ...state, state, gap: null,
            chunks: after < state.latestSeq ? [{ seq: 1, data: state.id }] : [] }), close() {} };
      },
    } });
    const runner = createRemoteUpRunner({ ...box, catalogue, terminalConsumer: effects.terminalConsumer,
      connector: { open: (_, handlers) => broker.open(handlers) }, contract: createStaticTrunkContractProvider(),
      clockSampler: { sample: async () => ({ ok: false, reason: 'clock-unqualified' }) } });
    try {
      expect(runner.start().ok).toBe(true);
      await until(() => runner.client?.getState() === 'ready');
      const grants = sessions.map(({ id, generation, incarnation }, index) => {
        const grant = local.setShareOptIn({ ...box, sid: nativeCatalogueSid(id), hostGeneration: generation, incarnation,
          liveChat: id !== 'terminal', ...(id === 'history' ? { historyConsent: HISTORY_CONSENT } : {}) });
        if (!grant.ok) throw new Error(grant.message);
        expect.soft(readShareAllowlist(box)).toMatchObject({ ok: true, file: { version: index + 1 } });
        return grant.entry;
      });
      const credit = { t: 'credit', receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 };
      broker.say({ ...credit, ch: 1 });
      broker.say({ t: 'watch.start', ch: 1 });
      await until(() => broker.of('cat.snapshot.end').length > 0);
      const rows = broker.of('cat.snapshot.part').flatMap(part => part.rows);
      const live: string[] = [];
      for (const { sid, shareRevision } of grants) {
        expect.soft(rows).toContainEqual(expect.objectContaining({ sid, shareRevision }));
        catalogue.withLiveChatAllowed(sid, shareRevision, () => live.push(sid));
      }
      expect.soft(live).toEqual(grants.slice(1).map(entry => entry.sid));
      expect(await Promise.all(grants.map(grant => isConversationAllowed({ ...box, ...grant }))))
        .toEqual([false, false, true]);
      for (const [index, { sid, shareRevision }] of grants.slice(0, 2).entries()) {
        const ch = index + 2;
        broker.say({ t: 'term.open', ch, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision });
        await until(() => broker.of('term.opened').some(r => r.ch === ch) || broker.of('err').some(r => r.ch === ch));
        expect(broker.of('err')).toEqual([]);
        sessions[index]!.latestSeq = 1;
        broker.say({ ...credit, ch });
        await until(() => broker.of('term.out').some(r => r.ch === ch));
      }
      expect(broker.of('term.out').map(r => Buffer.from(r.dataB64, 'base64').toString())).toEqual(['terminal', 'live']);
      const { sid, shareRevision } = grants[1]!;
      writeFileSync(local.resolveShareAllowlistFilePath(box), JSON.stringify({ version: 5, entries: grants }));
      for (const read of [readShareAllowlist, local.readShareAllowlist]) expect(read(box).ok).toBe(false);
      const sent: string[] = [];
      expect(catalogue.withShareAllowed(sid, () => sent.push('term'), { shareRevision }).allowed).toBe(false);
      expect(catalogue.withLiveChatAllowed(sid, shareRevision, () => sent.push('live')).allowed).toBe(false);
      expect(sent).toEqual([]);
    } finally {
      runner.stop();
      effects.dispose();
      box.dispose();
    }
  });

  it('does not send a credit-held list row withdrawn before credit arrives', async () => {
    const { box, broker, catalogue, dispose } = await catalogueRunner(['a1', 'b1', 'c1']);
    try {
      broker.say({ t: 'watch.start', ch: 1 });
      await until(() => catalogue.getProjection()?.rows.length === 3);
      expect(local.clearShareOptIn(nativeCatalogueSid('c1'), box).ok).toBe(true);
      broker.say({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
      await until(() => broker.of('cat.snapshot.end').length > 0);
      const rows = broker.of('cat.snapshot.part').flatMap(part => part.rows);
      expect(rows.map(row => row.sid).sort()).toEqual([nativeCatalogueSid('a1'), nativeCatalogueSid('b1')].sort());
    } finally {
      dispose();
    }
  });

  it('finishes a paused snapshot without the row withdrawn while it waited for credit', async () => {
    const ids = Array.from({ length: 17 }, (_, i) => `s${String(i + 1).padStart(2, '0')}`);
    const { box, broker, dispose } = await catalogueRunner(ids);
    try {
      broker.say({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 1, sendLimitBytes: 131_072 });
      broker.say({ t: 'watch.start', ch: 1 });
      await until(() => broker.of('cat.snapshot.part').length === 1);
      // The contract sorts rows by sid before paging (trunk-contract.ts), so
      // the unsent remainder is the largest sid, not the last input id.
      const withdrawn = nativeCatalogueSid(ids.reduce((a, b) => (nativeCatalogueSid(a) > nativeCatalogueSid(b) ? a : b)));
      expect(local.clearShareOptIn(withdrawn, box).ok).toBe(true);
      const bytes = broker.heard.find(item => item.record.t === 'cat.snapshot.part')!.body.byteLength;
      // Window cap is 8 records beyond the acked seq (trunk-credit.ts), so 1 + 8.
      broker.say({ t: 'credit', ch: 1, receivedThroughSeq: 1, receivedThroughBytes: bytes, sendLimitSeq: 9, sendLimitBytes: bytes + 131_072 });
      await until(() => broker.of('cat.snapshot.end').length > 0);
      expect(broker.of('cat.snapshot.part').flatMap(part => part.rows).map(row => row.sid)).not.toContain(withdrawn);
      expect(broker.of('cat.snapshot.end')[0]).toMatchObject({ partCount: 1, totalRows: 16 });
    } finally {
      dispose();
    }
  });

  it('connects, persists 0600 status file, reconnects with incremented generation, and stops cleanly', async () => {
    const dir = tempDir();
    const closed: string[] = [];
    const statusEvents: number[] = [];

    const link = createWorkstationLink({
      attachment: { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'enr-1' },
      nodeId: 'a'.repeat(32),
      statusRootDir: dir,
      now: () => 1_700_000_000_000,
      connector: {
        connect: async () => {
          const conn: WorkstationLinkConnection = {
            send: () => undefined,
            close: (_code, reason) => {
              closed.push(reason ?? 'closed');
            },
          };
          return conn;
        },
      },
      onStatusChange: (s) => statusEvents.push(s.generation),
    });

    const first = await link.connect();
    expect(first.generation).toBe(1);
    expect(link.owner.role()).toBe('node');
    expect(link.owner.phase()).toBe('HANDSHAKING');

    const statusPath = linkStatusFilePath(dir);
    expect(statSync(statusPath).mode & 0o777).toBe(0o600);
    expect(readLinkStatusFile(dir)?.generation).toBe(1);

    const second = await link.reconnect();
    expect(second.generation).toBe(2);
    expect(closed).toContain('reconnect');
    expect(readLinkStatusFile(dir)?.generation).toBe(2);

    link.stop('user-stop');
    expect(link.status().state).toBe('stopped');
    expect(link.owner.termination()?.code).toBe('user-stop');
    expect(statusEvents.length).toBeGreaterThanOrEqual(3);
  });

  it('refuses outbound operational frames before handshake completes (single owner gate)', () => {
    const link = createWorkstationLink({
      attachment: { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'enr-1' },
      nodeId: 'b'.repeat(32),
    });
    const out = link.dispatchOutbound('catalogue', { type: 'cat.delta', entries: [] });
    expect(out.ok).toBe(false);
  });

  it('writes and expires link status files cleanly', () => {
    const dir = tempDir();
    writeLinkStatusFile(dir, {
      version: 1,
      state: 'active',
      phase: 'ACTIVE',
      generation: 3,
      nodeId: 'c'.repeat(32),
      meshId: 'mesh-1',
      tenantId: 'tenant-1',
      enrolmentRef: 'enr-1',
      updatedAt: 1_000,
    });
    expect(readLinkStatusFile(dir, { timeoutMs: 500 })).toBeUndefined();
    expect(readLinkStatusFile(dir)?.generation).toBe(3);
  });

  it('plans catalogue updates using moved catalogue-plan module', () => {
    const sid = nativeCatalogueSid('native-1');
    const plan = planCatalogueUpdate(
      null,
      { rows: [{ sessionId: sid, name: 'dev', state: 'running', hostKind: 'native', operable: true }], truncatedRows: 0 },
    );
    expect(plan.kind).toBe('snapshot');
  });
});
