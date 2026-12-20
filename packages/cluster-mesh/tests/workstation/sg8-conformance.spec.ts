// SG-8 wire conformance suite: validates Remote V6 catalogue rows (matching
// h2a toWireRow fields plus optional Sentropic workspaceId), snapshots/deltas,
// credit grants, term.out/term.in framing, and clause-24 enrolmentFingerprint.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const H2A_WIRE_FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/h2a-to-wire-row.json', import.meta.url), 'utf8'),
) as {
  provenance: { repo: string; commit: string; sourceUnchangedSince: string };
  joinedLiveRow: Record<string, unknown>;
  joinedExcludedRow: Record<string, unknown>;
  c5Cat01MinimalRow: Record<string, unknown>;
};
import { enrolmentFingerprint, jcsCanonicalize } from '../../src/node-enrolment/index.js';
import {
  buildTrunkCatalogueDeltas,
  buildTrunkCatalogueSnapshot,
  buildTrunkTermOutRecords,
  validateTrunkRecord,
  type TrunkCatalogueSourceRow,
} from '../../src/trunk/index.js';

const BASE_ROW: TrunkCatalogueSourceRow = {
  sid: 'n-0123456789abcdef0123456789abcdef',
  name: 'claude-session',
  workspaceLabel: 'sentropic',
  cliHost: 'claude',
  workStatus: 'idle',
  terminalHost: 'native',
  startedAt: '2026-12-19T22:00:00.000Z',
};

const V6_ROW: TrunkCatalogueSourceRow = {
  ...BASE_ROW,
  instanceId: 'i-0123456789abcdef0123456789abcdef',
  instanceStatus: 'live',
  lastHeartbeat: '2026-12-19T22:05:00.000Z',
  operable: true,
  excluded: false,
  generation: '42',
  incarnation: '7',
  shareRevision: 'AAAAAAAAAAAAAAAAAAAAAA',
  workspaceId: '01950000-0000-7000-8000-000000000001',
};

const OPEN_GATE = { assertOpen: () => ({ ok: true as const }) };

describe('SG-8 trunk and enrolment wire conformance', () => {
  it('accepts reconciled V6 catRow fields in snapshot and delta records', () => {
    const snap = buildTrunkCatalogueSnapshot({
      nodeId: '0123456789abcdef0123456789abcdef',
      snapId: 'snap-sg8',
      rows: [V6_ROW],
      catSeq: 1,
      s: 0,
    });
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    for (const record of snap.records) expect(validateTrunkRecord(record)).toEqual({ ok: true });
    const delta = buildTrunkCatalogueDeltas({
      nodeId: '0123456789abcdef0123456789abcdef',
      upserts: [V6_ROW],
      removes: [],
      catSeq: 3,
      s: 2,
    });
    expect(delta.records).toHaveLength(1);
    expect(validateTrunkRecord(delta.records[0]!)).toEqual({ ok: true });
  });

  it('keeps strict rejection for unknown fields, local ws: ids, and bad shareRevision', () => {
    const wrap = (row: Record<string, unknown>) => ({
      v: 1, t: 'cat.snapshot.part', ch: 1, s: 0, catSeq: 1,
      nodeId: '0123456789abcdef0123456789abcdef', snapId: 'snap-sg8', part: 0, rows: [row],
    });
    expect(validateTrunkRecord(wrap({ ...V6_ROW, unknownField: 1 }))).toEqual({
      ok: false, code: 'trunk_schema_unknown_field', field: 'rows[0].unknownField',
    });
    expect(validateTrunkRecord(wrap({ ...V6_ROW, workspaceId: 'ws:local-only' }))).toEqual({
      ok: false, code: 'trunk_schema_bad_field', field: 'rows[0].workspaceId',
    });
    expect(validateTrunkRecord(wrap({ ...V6_ROW, shareRevision: 'short' }))).toEqual({
      ok: false, code: 'trunk_schema_bad_field', field: 'rows[0].shareRevision',
    });
  });

  it('produces canonical JCS ordering identical across field insertion orders', () => {
    const reordered = {
      workspaceId: V6_ROW.workspaceId, sid: V6_ROW.sid, operable: V6_ROW.operable,
      name: V6_ROW.name, startedAt: V6_ROW.startedAt, terminalHost: V6_ROW.terminalHost,
      workStatus: V6_ROW.workStatus, cliHost: V6_ROW.cliHost, workspaceLabel: V6_ROW.workspaceLabel,
    };
    expect(jcsCanonicalize(reordered)).toBe(
      `{"cliHost":"claude","name":"claude-session","operable":true,"sid":"${BASE_ROW.sid}","startedAt":"2026-12-19T22:00:00.000Z","terminalHost":"native","workStatus":"idle","workspaceId":"${V6_ROW.workspaceId}","workspaceLabel":"sentropic"}`,
    );
  });

  it('validates credit grant, term.out, and term.in wire records', () => {
    expect(validateTrunkRecord({
      v: 1, t: 'credit', ch: 1, s: 0,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 32, sendLimitBytes: 65536,
    })).toEqual({ ok: true });
    const out = buildTrunkTermOutRecords(
      { sid: BASE_ROW.sid, incarnation: 1, ch: 2, firstS: 1, activationGate: OPEN_GATE },
      [{ seq: 1, raw: new TextEncoder().encode('hello'), atMs: 100 }],
    );
    expect(out.ok).toBe(true);
    if (out.ok) expect(validateTrunkRecord(out.records[0]!)).toEqual({ ok: true });
    expect(validateTrunkRecord({
      v: 1, t: 'term.in', ch: 2, s: 2, sid: BASE_ROW.sid,
      generation: 1, incarnation: 1, epoch: 1, inSeq: 1,
      ackThrough: 0, origin: 'user', dataB64: Buffer.from('ls\n').toString('base64'),
    })).toEqual({ ok: true });
  });

  it('matches clause-24 RFC 4648 base32 enrolmentFingerprint format and SHA-256 prefix', () => {
    const { publicKey } = generateKeyPairSync('ed25519');
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    const raw = new Uint8Array(spki.subarray(12));
    const fp = enrolmentFingerprint(raw);
    expect(fp).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const digest = createHash('sha256').update(raw).digest().subarray(0, 10);
    let bits = 0;
    let count = 0;
    let expected = '';
    for (const byte of digest) {
      bits = (bits << 8) | byte;
      count += 8;
      while (count >= 5) {
        expected += alphabet[(bits >>> (count - 5)) & 31];
        count -= 5;
      }
    }
    expect(fp).toBe(`${expected.slice(0, 4)}-${expected.slice(4, 8)}-${expected.slice(8, 12)}-${expected.slice(12, 16)}`);
  });

  it('accepts real h2a toWireRow joined live and excluded fixtures through validateTrunkRecord', () => {
    expect(H2A_WIRE_FIXTURE.provenance.repo).toBe('rhanka/h2a');
    expect(H2A_WIRE_FIXTURE.provenance.commit).toMatch(/^[0-9a-f]{40}$/);
    const wrap = (row: Record<string, unknown>) => ({
      v: 1, t: 'cat.snapshot.part', ch: 1, s: 0, catSeq: 1,
      nodeId: '0123456789abcdef0123456789abcdef', snapId: 'snap-h2a', part: 0, rows: [row],
    });
    expect(H2A_WIRE_FIXTURE.joinedLiveRow.operable).toBe(true);
    expect(validateTrunkRecord(wrap(H2A_WIRE_FIXTURE.joinedLiveRow))).toEqual({ ok: true });
    expect(H2A_WIRE_FIXTURE.joinedExcludedRow.operable).toBe(false);
    expect(H2A_WIRE_FIXTURE.joinedExcludedRow.excluded).toBe(true);
    expect(validateTrunkRecord(wrap(H2A_WIRE_FIXTURE.joinedExcludedRow))).toEqual({ ok: true });
    // Minimal C5-CAT-01 row omits §7.2-required presence fields (name, workspaceLabel,
    // cliHost, workStatus, startedAt); catRow fails closed with trunk_schema_missing_field.
    expect(validateTrunkRecord(wrap(H2A_WIRE_FIXTURE.c5Cat01MinimalRow))).toEqual({
      ok: false, code: 'trunk_schema_missing_field', field: 'rows[0].name',
    });
  });
});
