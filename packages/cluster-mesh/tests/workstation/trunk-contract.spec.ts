import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  TRUNK_PROTOCOL_VERSION,
  canonicalTrunkJson,
  createStaticTrunkContractProvider,
  isTrunkRecord,
  signTrunkAuthPayload,
  verifyTrunkAuthPayload,
  type CatalogueSessionRow,
  type TrunkAuthPayload,
} from '../../src/workstation/link/index.js';

describe('workstation/link verbatim types.ts and trunk-contract.ts', () => {
  const provider = createStaticTrunkContractProvider();

  it('round-trips a length-prefixed JCS frame and refuses legacy monolithic cat.snapshot', () => {
    const record = {
      v: TRUNK_PROTOCOL_VERSION,
      t: 'cat.snapshot.end',
      ch: 1,
      s: 2,
      nodeId: 'n-test',
      snapId: 'snap-1',
      catSeq: 2,
      partCount: 0,
      totalRows: 0,
      truncatedRows: 0,
    };
    const frame = provider.encodeFrame(record);
    const decoded = provider.decodeFrame(frame);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(canonicalTrunkJson(decoded.record)).toBe(canonicalTrunkJson(record));
    }

    expect(() =>
      provider.encodeFrame({
        v: TRUNK_PROTOCOL_VERSION,
        t: 'cat.snapshot',
        ch: 1,
        s: 3,
      }),
    ).toThrow(/legacy-monolithic-snapshot/);
  });

  it('validates ready records fail-closed when authority fields are missing', () => {
    expect(
      isTrunkRecord({
        v: TRUNK_PROTOCOL_VERSION,
        t: 'ready',
        ch: 0,
        s: 1,
        linkGeneration: 1,
        serverTime: '2026-12-20T00:00:00.000Z',
        bindNonce: 'nonce-1',
        syncGeneration: 1,
        stateSync: 'full',
      }),
    ).toBe(false);

    expect(
      isTrunkRecord({
        v: TRUNK_PROTOCOL_VERSION,
        t: 'watch.stop',
        ch: 1,
        s: 4,
      }),
    ).toBe(true);
  });

  it('signs and verifies TrunkAuthPayload with Ed25519 over canonical JCS JSON', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const payload: TrunkAuthPayload = {
      nonce: 'n-1',
      meshId: 'mesh-1',
      tenantId: 'tenant-1',
      endpoint: 'wss://example.test/trunk',
      serverTime: 1700000000,
      nodeId: 'n-abc',
      enrolmentRef: 'enr-1',
      protocolVersions: [1],
      clientTime: 1700000001,
    };
    const sig = signTrunkAuthPayload(payload, privateKey);
    expect(verifyTrunkAuthPayload(payload, sig, publicKey)).toBe(true);
    expect(verifyTrunkAuthPayload({ ...payload, tenantId: 'other' }, sig, publicKey)).toBe(false);
  });

  it('plans catalogue snapshot paging within static record bounds', () => {
    const rows: CatalogueSessionRow[] = [
      {
        sessionId: 'n-sess1',
        state: 'active',
        hostKind: 'native',
        operable: true,
        name: 'demo',
      },
    ];
    const plan = provider.planCatalogueSnapshot({
      nodeId: 'n-node1',
      snapId: 'snap-1',
      rows,
      truncatedRows: 0,
    });
    expect(plan.partCount).toBeGreaterThanOrEqual(1);
    expect(plan.totalEncodedBytes).toBeGreaterThan(0);
  });
});
