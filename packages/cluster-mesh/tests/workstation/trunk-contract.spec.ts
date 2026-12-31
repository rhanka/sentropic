import { createStaticTrunkContractProvider as stationCodec } from "../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js";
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

it('rejects noncanonical, duplicate-key and wrong-direction Claude frames', () => {
  const codec = stationCodec();
  const query = { v: 1, t: 'x-sx-claude', s: 7, ch: 2, sid: 'synthetic', kind: 'query' };
  const encode = (body: string) => {
    const length = Buffer.byteLength(body);
    const frame = Buffer.alloc(4 + length);
    frame.writeUInt32BE(length, 0);
    frame.write(body, 4);
    return frame;
  };
  const canonical = canonicalTrunkJson(query);
  expect(codec.decodeFrame(encode(canonical))).toMatchObject({ ok: true, record: query });
  for (const invalid of [
    ' ' + canonical, '\ufeff' + canonical, canonical.replace('"s":7', '"s":7,"s":7'),
    canonical.replace('"s":7', '"\\u0073":7,"s":7'),
    canonical.replace('"query"', '"state"'), canonical.replace('"ch":2', '"ch":1'),
    canonical.replace('"sid":"synthetic"', '"sid":"' + 'x'.repeat(8193) + '"'),
  ]) {
    expect(codec.decodeFrame(encode(invalid))).toMatchObject({ ok: false, code: 'invalid-claude-frame', discardedSequence: 7 });
  }
});

it('ends a shortened capped snapshot as complete', () => {
  const provider = stationCodec();
  const rows = Array.from({ length: 512 }, (_, i) => ({
    sessionId: `n-s${String(i).padStart(4, '0')}`,
    state: 'running',
    hostKind: 'native' as const,
    operable: true,
  }));
  const excluded = rows[20]!.sessionId;
  let cursor: unknown = null;
  let seq = 0;
  const records: { t: string; rows?: readonly { sid?: unknown }[]; totalRows?: number; truncatedRows?: number }[] = [];
  for (let part = 0; part < 40; part++) {
    const prepared = provider.prepareNextCatalogueRecord({
      mode: 'snapshot', nodeId: 'n-node1', snapId: 'snap-1', rows, truncatedRows: 3, cursor,
      // Only the second call drops the row; the end arrives many calls later.
      ...(part === 1 ? { excludeSids: [excluded] } : {}),
      nextCatSeq: ++seq, nextSeq: seq,
    });
    if (!prepared) break;
    records.push(prepared.record as unknown as typeof records[number]);
    cursor = prepared.nextCursor;
    if (cursor === null) break;
  }
  const sentSids = records.flatMap(record => record.rows ?? []).map(row => String(row.sid));
  expect(sentSids).toHaveLength(511);
  expect(sentSids).not.toContain(excluded);
  expect(records.at(-1)).toMatchObject({ t: 'cat.snapshot.end', totalRows: 511, truncatedRows: 0 });
});
