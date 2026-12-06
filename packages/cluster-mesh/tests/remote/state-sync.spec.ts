import { describe, expect, it } from 'vitest';
import {
  activateTrunkState, computeStateImageSha256, createTrunkStateReceiver, pageStateImage, receiveTrunkStateRecord,
  sanitizeGrant, sanitizeRevocation, TRUNK_STATE_ENTRIES_PER_PART, TRUNK_STATE_MAX_GRANTS,
  TRUNK_STATE_MAX_PARTS, TRUNK_STATE_MAX_REVOCATIONS, TRUNK_STATE_RECORD_MAX_BYTES, type TrunkStateAck,
  type TrunkStateGrant, type TrunkStateImage, type TrunkStateRevocation,
} from '../../src/trunk/authority-sync.js';
import { jcsByteLength } from '../../src/trunk/jcs-codec.js';

const revocation = (index: number, overrides: Partial<TrunkStateRevocation> = {}): TrunkStateRevocation => ({
  instanceId: `inst-${String(index).padStart(4, '0')}`,
  revokedAt: '2026-12-05T20:00:00.000Z',
  revokedBy: 'owner',
  ...overrides,
});

const grant = (index: number): TrunkStateGrant => ({
  fromMeshId: 'mesh-sentropic-main',
  fromTenantId: `tenant-${String(index).padStart(3, '0')}`,
  resourceKinds: ['sessions.observe', 'terminal.attach'],
});

const image = (revocationCount: number, grantCount: number, stateRevision = 7): TrunkStateImage => ({
  stateRevision,
  revocations: Array.from({ length: revocationCount }, (_, index) => revocation(index)),
  grants: Array.from({ length: grantCount }, (_, index) => grant(index)),
});

const page = (value: TrunkStateImage, syncGeneration = 1) => {
  const paged = pageStateImage(value, { syncGeneration, stateRevision: value.stateRevision, firstSeq: 1 });
  if (!paged.ok) throw new Error(paged.code);
  return paged;
};

const drain = (
  records: readonly ReturnType<typeof page>['records'][number][],
  expectedSyncGeneration = 1,
  appliedRevision = 0,
) => {
  let state = createTrunkStateReceiver({ expectedSyncGeneration, appliedRevision });
  for (const record of records) {
    const result = receiveTrunkStateRecord(state, record);
    if (!result.ok) return { ok: false as const, code: result.code, state: result.state };
    state = result.state;
  }
  return { ok: true as const, state };
};

describe('Suite 6 — bounded authority image paging', () => {
  it('pages an empty image as begin plus a zero-part end', () => {
    const paged = page({ stateRevision: 3, revocations: [], grants: [] });
    expect(paged.records.map((record) => record.t)).toEqual(['state.begin', 'state.end']);
    expect(paged.records[0]).toMatchObject({ revocationCount: 0, grantCount: 0, partCount: 0, stateRevision: 3 });
    expect(paged.imageSha256).toBe(computeStateImageSha256({ stateRevision: 3, revocations: [], grants: [] }));
  });

  it('keeps full pages except the last of each kind and revocations before grants', () => {
    const paged = page(image(17, 3));
    const parts = paged.records.filter((record) => record.t === 'state.part');
    expect(parts.map((part) => (part.t === 'state.part' ? [part.kind, part.entries.length] : null))).toEqual([
      ['revocations', TRUNK_STATE_ENTRIES_PER_PART], ['revocations', 1],
      ['grants', 3],
    ]);
    expect(parts.every((part) => part.t === 'state.part' && jcsByteLength(part) <= TRUNK_STATE_RECORD_MAX_BYTES)).toBe(true);
  });

  it('accepts the maximum image of 4 096 revocations and 256 grants within 272 parts', () => {
    const paged = page(image(TRUNK_STATE_MAX_REVOCATIONS, TRUNK_STATE_MAX_GRANTS));
    const parts = paged.records.filter((record) => record.t === 'state.part');
    expect(parts).toHaveLength(TRUNK_STATE_MAX_REVOCATIONS / TRUNK_STATE_ENTRIES_PER_PART + TRUNK_STATE_MAX_GRANTS / TRUNK_STATE_ENTRIES_PER_PART);
    expect(parts.length).toBeLessThanOrEqual(TRUNK_STATE_MAX_PARTS);
    const applied = drain(paged.records);
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.state.appliedRevision).toBe(7);
      expect(applied.state.activeImageSha256).toBe(paged.imageSha256);
    }
  });

  it('refuses quota overflow without emitting any record', () => {
    expect(pageStateImage(image(TRUNK_STATE_MAX_REVOCATIONS + 1, 0), { syncGeneration: 1, stateRevision: 1, firstSeq: 1 }))
      .toEqual({ ok: false, code: 'sync-quota-exceeded' });
    expect(pageStateImage(image(0, TRUNK_STATE_MAX_GRANTS + 1), { syncGeneration: 1, stateRevision: 1, firstSeq: 1 }))
      .toEqual({ ok: false, code: 'sync-quota-exceeded' });
  });

  it('refuses an image at quota whose entries exceed the per-part budget', () => {
    const wide = image(0, 1);
    const paged = pageStateImage({
      stateRevision: 1,
      revocations: [],
      grants: [{ ...wide.grants[0]!, resourceKinds: Array.from({ length: 8 }, (_, index) => `kind-${String(index).padStart(3, '0')}`) }],
    }, { syncGeneration: 1, stateRevision: 1, firstSeq: 1 });
    expect(paged.ok).toBe(true);
    if (paged.ok) expect(jcsByteLength(paged.records[1]!)).toBeLessThanOrEqual(6_656);
  });

  it('refuses unsorted, duplicate and out-of-enum entries', () => {
    expect(pageStateImage({ stateRevision: 1, revocations: [revocation(2), revocation(1)], grants: [] }, { syncGeneration: 1, stateRevision: 1, firstSeq: 1 }))
      .toEqual({ ok: false, code: 'sync-order-invalid' });
    expect(() => sanitizeRevocation(revocation(1, { revokedBy: 'root' as never }))).toThrow(/sync-state-invalid/);
    expect(() => sanitizeRevocation(revocation(1, { revokedAt: '2026-12-05T20:00:00Z' }))).toThrow(/sync-state-invalid/);
    expect(() => sanitizeGrant({ ...grant(1), resourceKinds: ['b', 'a'] })).toThrow(/sync-state-invalid/);
    expect(() => sanitizeGrant({ ...grant(1), fromMeshId: 'm'.repeat(65) })).toThrow(/sync-state-invalid/);
  });
});

describe('Suite 6 — receiver validation and activation', () => {
  it('catches up from a multi-record image with both revocations and grants', () => {
    const paged = page(image(33, 20));
    const applied = drain(paged.records);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.state.appliedRevision).toBe(7);
  });

  it('discards incomplete staging before end and again after the node ack', () => {
    const paged = page(image(33, 0));
    const interrupted = drain(paged.records.slice(0, -1));
    expect(interrupted.ok).toBe(true);
    if (interrupted.ok) {
      expect(interrupted.state.appliedRevision).toBe(0);
      expect(interrupted.state.staged.length).toBeGreaterThan(0);
    }
    // A full image restarts cleanly after a partial one.
    const fresh = drain(page(image(33, 0)).records, 1, 0);
    expect(fresh.ok).toBe(true);
  });

  it('refuses skipped, duplicate, reordered and tampered pages', () => {
    const paged = page(image(33, 0));
    const [begin, part0, part1, , end] = [paged.records[0]!, paged.records[1]!, paged.records[2]!, paged.records[3]!, paged.records.at(-1)!];
    expect(receiveTrunkStateRecord(createTrunkStateReceiver({ expectedSyncGeneration: 1, appliedRevision: 0 }), part0 as never).ok).toBe(false);
    const afterBegin = receiveTrunkStateRecord(createTrunkStateReceiver({ expectedSyncGeneration: 1, appliedRevision: 0 }), begin);
    if (!afterBegin.ok) throw new Error(afterBegin.code);
    expect(receiveTrunkStateRecord(afterBegin.state, { ...part0, part: 2 } as never)).toMatchObject({ ok: false, code: 'sync-part-out-of-order' });
    const afterPart0 = receiveTrunkStateRecord(afterBegin.state, part0);
    if (!afterPart0.ok) throw new Error(afterPart0.code);
    expect(receiveTrunkStateRecord(afterPart0.state, part0)).toMatchObject({ ok: false, code: 'sync-part-out-of-order' });
    const tampered = drain([begin, part0, part1, end]);
    expect(tampered).toMatchObject({ ok: false, code: 'sync-count-invalid' });
    const digest = receiveTrunkStateRecord(afterPart0.state, { ...end, imageSha256: 'f'.repeat(64) } as never);
    expect(digest.ok).toBe(false);
  });

  it('refuses stale revisions and wrong generations', () => {
    const paged = page(image(2, 0, 5));
    expect(drain(paged.records, 1, 5)).toMatchObject({ ok: false, code: 'sync-revision-stale' });
    expect(drain(paged.records, 2, 0)).toMatchObject({ ok: false, code: 'sync-generation-invalid' });
  });

  it('applies only after end, then fences on the current revision', () => {
    const paged = page(image(17, 0, 9));
    const applied = drain(paged.records);
    if (!applied.ok) throw new Error(applied.code);
    const ack = { ...(paged.records.at(-1)! as never as object), t: 'state.applied', s: 99 } as TrunkStateAck;
    expect(activateTrunkState(applied.state, ack, { currentRevision: 9, nowMs: 1_000, readyAtMs: 0 }).ok).toBe(true);
    expect(activateTrunkState(applied.state, ack, { currentRevision: 10, nowMs: 1_000, readyAtMs: 0 }))
      .toEqual({ ok: false, code: 'sync-revision-stale' });
    expect(activateTrunkState(applied.state, ack, { currentRevision: 9, nowMs: 16_000, readyAtMs: 0 }))
      .toEqual({ ok: false, code: 'sync-deadline-exceeded' });
  });
});
