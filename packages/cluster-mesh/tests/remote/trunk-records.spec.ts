// RM-C record schemas (SPEC_EVOL_REMOTE_FASTLANE.md §7.2): every day-1
// trunk record is validated field for field against the closed v1
// schemas. Unknown types, unknown fields, missing fields, bad enums and
// broken bounds are refused before application; x-* forward-compat
// records pass the envelope only.
import { describe, expect, it } from 'vitest';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import {
  TRUNK_DAY1_RECORD_MAX_BYTES,
  TRUNK_RECORD_MAX_BYTES,
  decodeTrunkFrame,
  encodeTrunkFrame,
  trunkRecordJcsBytes,
  trunkRecordMaxEncodedBytes,
} from '../../src/trunk/wire.js';

const NONCE = 'A'.repeat(22);
const SIG_64B = 'A'.repeat(86) + '=='; // 88 base64 chars, 64 raw Ed25519 bytes
const KEY_32B = 'A'.repeat(43) + '='; // 44 base64 chars, 32 raw bytes
const FINGERPRINT = 'MFRG-G43F-EZCQ-PLBD';
const ISO = '2025-06-01T12:00:00Z';
const IMAGE_SHA = 'a'.repeat(64);

const rec = (t: string, ch: number, fields: Record<string, unknown> = {}, s = 0): Record<string, unknown> => ({
  v: 1,
  t,
  ch,
  s,
  ...fields,
});

const row = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  sid: 'sess-1',
  name: 'main',
  workspaceLabel: 'default',
  cliHost: 'cli.example',
  workStatus: 'running',
  terminalHost: 'ws-01',
  startedAt: ISO,
  ...overrides,
});

const refusedCode = (record: unknown): string => {
  const result = validateTrunkRecord(record);
  expect(result).not.toEqual({ ok: true });
  return (result as { code: string }).code;
};

const accepted = (record: unknown): void => {
  expect(validateTrunkRecord(record)).toEqual({ ok: true });
};

// Deterministic standard base64 of exactly `rawBytes` raw bytes.
const base64Of = (rawBytes: number): string => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < rawBytes; i += 3) {
    const remaining = rawBytes - i;
    out += alphabet[i % 64];
    out += alphabet[(i + 1) % 64];
    out += remaining > 1 ? alphabet[(i + 2) % 64] : '=';
    out += remaining > 2 ? alphabet[(i + 3) % 64] : '=';
  }
  return out;
};

// One valid record per §7.2 day-1 type, at its home channel.
const CORPUS: Record<string, Record<string, unknown>> = {
  hello: rec('hello', 0, {
    nonce: NONCE,
    meshId: 'remote-prod',
    endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    serverTime: ISO,
    protocolVersions: ['trunk/1'],
  }),
  auth: rec('auth', 0, {
    nonce: NONCE,
    meshId: 'remote-prod',
    endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    serverTime: ISO,
    nodeId: 'node-001',
    enrolmentRef: 'er-001',
    protocolVersions: ['trunk/1'],
    clientMeta: { clientVersion: 'h2a/0.27.0', platform: 'linux', arch: 'x64' },
    clientTime: ISO,
    sig: SIG_64B,
  }),
  ready: rec('ready', 0, {
    linkGeneration: 1,
    serverTime: ISO,
    bindNonce: NONCE,
    syncGeneration: 1,
    stateSync: 'full',
    linkAuthExpiresAt: ISO,
    refreshExpiresAt: ISO,
    hardExpiresAt: ISO,
    expiryWarningDays: 14,
    stepUpRequired: false,
  }),
  ping: rec('ping', 0, { probeId: NONCE }),
  pong: rec('pong', 0, { probeId: NONCE }),
  revoked: rec('revoked', 0, { reason: 'revoked' }),
  superseded: rec('superseded', 0),
  kill: rec('kill', 0),
  bye: rec('bye', 0),
  'state.begin': rec('state.begin', 0, {
    syncGeneration: 1,
    stateRevision: 7,
    revocationCount: 2,
    grantCount: 1,
    partCount: 2,
  }),
  'state.part': rec('state.part', 0, {
    syncGeneration: 1,
    part: 0,
    kind: 'revocations',
    entries: [{ instanceId: 'inst-1', revokedAt: ISO, revokedBy: 'user' }],
  }),
  'state.end': rec('state.end', 0, {
    syncGeneration: 1,
    stateRevision: 7,
    partCount: 2,
    imageSha256: IMAGE_SHA,
  }),
  'state.applied': rec('state.applied', 0, { syncGeneration: 1, stateRevision: 7, imageSha256: IMAGE_SHA }),
  'state.active': rec('state.active', 0, { syncGeneration: 1, stateRevision: 7, imageSha256: IMAGE_SHA }),
  'enrol.lifecycle': rec('enrol.lifecycle', 0, {
    kind: 'expiry-warning',
    hardExpiresAt: ISO,
    daysRemaining: 14,
    reason: 'approaching-limit',
  }),
  'instance.bind': rec('instance.bind', 0, {
    instanceId: 'inst-1',
    instancePublicKey: KEY_32B,
    instanceFingerprint: FINGERPRINT,
    bindNonce: NONCE,
    sig: SIG_64B,
  }),
  'instance.bound': rec('instance.bound', 0, {
    instanceId: 'inst-1',
    status: 'live',
    reason: '',
    bindNonce: NONCE,
  }),
  'instance.revoked': rec('instance.revoked', 0, {
    instanceId: 'inst-1',
    revokedAt: ISO,
    revokedBy: 'node',
    stateRevision: 7,
  }),
  'prop.grant': rec('prop.grant', 0, { stateRevision: 7 }),
  'prop.push': rec('prop.push', 0, {
    xferId: 'xfer-1',
    fromMeshId: 'mesh-a',
    fromTenantId: 'tenant-a',
    fromEnrolmentRef: 'er-a',
    resourceKind: 'session',
    resourceId: 'res-1',
    meta: { source: 'agent' },
  }),
  'prop.ack': rec('prop.ack', 0, { xferId: 'xfer-1', status: 'accepted', reason: '' }),
  'watch.start': rec('watch.start', 0),
  'watch.stop': rec('watch.stop', 0),
  'cat.snapshot.part': rec('cat.snapshot.part', 1, {
    catSeq: 1,
    nodeId: 'node-001',
    snapId: 'snap-1',
    part: 0,
    rows: [row()],
  }),
  'cat.snapshot.end': rec('cat.snapshot.end', 1, {
    catSeq: 2,
    nodeId: 'node-001',
    snapId: 'snap-1',
    partCount: 1,
    totalRows: 1,
    truncatedRows: 0,
  }),
  'cat.delta': rec('cat.delta', 1, {
    catSeq: 3,
    nodeId: 'node-001',
    upserts: [row()],
    removes: ['sess-2'],
  }),
  'term.open': rec('term.open', 2, {
    sid: 'sess-1',
    nodeId: 'node-001',
    mode: 'observe',
    afterSeq: null,
    receivedSegBytes: 0,
    cols: 80,
    rows: 24,
  }),
  resume: rec('resume', 2, {
    sid: 'sess-1',
    nodeId: 'node-001',
    generation: 1,
    incarnation: 1,
    afterSeq: null,
    receivedSegBytes: 0,
    epoch: null,
    lastAckedInSeq: 0,
  }),
  'term.in.sync': rec('term.in.sync', 2, {
    sid: 'sess-1',
    generation: 1,
    incarnation: 1,
    epoch: 1,
    lastAckedInSeq: 3,
  }),
  'term.in.synced': rec('term.in.synced', 2, { sid: 'sess-1', epoch: 1, syncedThroughInSeq: 3, evicted: false }),
  'term.opened': rec('term.opened', 2, {
    sid: 'sess-1',
    generation: 1,
    incarnation: 1,
    status: 'attached',
    latestSeq: 0,
    gap: false,
    modePrefix: 'xterm-256color',
    controllerEpoch: 0,
    holderKind: 'none',
    size: { cols: 80, rows: 24 },
  }),
  'term.out': rec('term.out', 2, {
    sid: 'sess-1',
    incarnation: 1,
    firstSeq: 1,
    lastSeq: 1,
    seg: 0,
    segLast: true,
    dataB64: base64Of(16),
  }),
  'term.gap': rec('term.gap', 2, { fromSeq: 1, toSeq: 2 }),
  'term.in': rec('term.in', 2, {
    sid: 'sess-1',
    generation: 1,
    incarnation: 1,
    epoch: 1,
    inSeq: 1,
    ackThrough: 0,
    origin: 'user',
    dataB64: base64Of(32),
  }),
  'term.in.ack': rec('term.in.ack', 2, { inSeq: 1, result: 'applied', reason: '' }),
  'term.ctl': rec('term.ctl', 2, { sid: 'sess-1', generation: 1, incarnation: 1, action: 'acquire' }),
  'term.ctl.state': rec('term.ctl.state', 2, {
    sid: 'sess-1',
    state: 'granted',
    epoch: 1,
    generation: 1,
    incarnation: 1,
  }),
  'term.resize': rec('term.resize', 2, { sid: 'sess-1', cols: 120, rows: 40 }),
  'term.stop': rec('term.stop', 2, { sid: 'sess-1', generation: 1, incarnation: 1 }),
  'term.exit': rec('term.exit', 2, { sid: 'sess-1', code: 0 }),
  'term.close': rec('term.close', 2, { sid: 'sess-1' }),
  credit: rec('credit', 1, {
    receivedThroughSeq: 0,
    receivedThroughBytes: 0,
    sendLimitSeq: 8,
    sendLimitBytes: 131072,
  }),
  err: rec('err', 0, { code: 'catalogue-too-large', retryable: false, serverTime: ISO }),
  'sx.event': rec('sx.event', 2, {
    sid: 'sess-1',
    producer: 'h2a',
    cliSeq: 1,
    kind: 'content-delta',
    payload: { text: 'hello' },
  }),
  'sx.input': rec('sx.input', 2, { sid: 'sess-1', inputId: 'idem-1', text: 'ls -la' }),
  'sx.permission': rec('sx.permission', 2, {
    sid: 'sess-1',
    requestId: 'req-1',
    decision: 'allow',
    argsDigest: IMAGE_SHA,
  }),
};

describe('trunk record schemas', () => {
  it.each(['allow-once', 'allow-always'])('rejects %s in the schema and on either side of the codec', decision => {
    const legacy = { ...CORPUS['sx.permission'], decision };
    expect(refusedCode(legacy)).toBe('trunk_schema_bad_field');
    expect(() => encodeTrunkFrame(legacy)).toThrow('invalid sx.permission decision');
    // Feed a canonical frame from an old sender without using the current encoder.
    const bytes = trunkRecordJcsBytes(legacy);
    const frame = new Uint8Array(4 + bytes.length);
    new DataView(frame.buffer).setUint32(0, bytes.length);
    frame.set(bytes, 4);
    expect(() => decodeTrunkFrame(frame)).toThrow('invalid sx.permission decision');
  });

  it('accepts every §7.2 day-1 record at its home channel', () => {
    for (const [type, record] of Object.entries(CORPUS)) {
      expect(validateTrunkRecord(record), type).toEqual({ ok: true });
    }
  });

  it('validates the shared envelope before any type schema', () => {
    expect(refusedCode(['hello'])).toBe('trunk_schema_not_object');
    expect(refusedCode({ ...CORPUS.hello, v: 2 })).toBe('trunk_schema_bad_version');
    expect(refusedCode({ ...CORPUS.hello, t: '' })).toBe('trunk_schema_bad_type');
    expect(refusedCode({ ...CORPUS.hello, t: 7 })).toBe('trunk_schema_bad_type');
    expect(refusedCode({ t: 'hello', ch: 0, s: 0, nonce: NONCE })).toBe('trunk_schema_bad_version');
    expect(refusedCode({ ...CORPUS.hello, ch: 1.5 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS.hello, ch: -1 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS.hello, ch: '0' })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS.hello, s: -1 })).toBe('trunk_schema_bad_sequence');
    expect(refusedCode({ ...CORPUS.hello, s: 1.5 })).toBe('trunk_schema_bad_sequence');
    expect(refusedCode({ ...CORPUS.hello, s: Number.MAX_SAFE_INTEGER + 1 })).toBe('trunk_schema_bad_sequence');
    const missingS = { ...CORPUS.hello } as Record<string, unknown>;
    delete missingS.s;
    expect(refusedCode(missingS)).toBe('trunk_schema_missing_field');
  });

  it('refuses unknown types and passes x-* forward-compat records envelope-only', () => {
    expect(refusedCode(rec('spanpt', 0))).toBe('trunk_schema_unknown_type');
    expect(refusedCode(rec('term', 2))).toBe('trunk_schema_unknown_type');
    accepted(rec('x-foo', 3, { anything: ['goes'] }, 9));
  });

  it('binds each record type to its §7.1 channel rule', () => {
    expect(refusedCode({ ...CORPUS.hello, ch: 1 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS.auth, ch: 2 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], ch: 0 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS['cat.delta'], ch: 2 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS['term.open'], ch: 1 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS['term.out'], ch: 1 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS['sx.event'], ch: 1 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS['enrol.lifecycle'], ch: 1 })).toBe('trunk_schema_bad_channel');
    expect(refusedCode({ ...CORPUS.credit, ch: 0 })).toBe('trunk_schema_bad_channel');
    accepted({ ...CORPUS.credit, ch: 2 });
    accepted({ ...CORPUS.err, ch: 0 });
    accepted({ ...CORPUS.err, ch: 1 });
    accepted({ ...CORPUS.err, ch: 7 });
  });

  it('refuses unknown and missing fields on closed schemas', () => {
    expect(refusedCode({ ...CORPUS.hello, extra: 1 })).toBe('trunk_schema_unknown_field');
    expect(refusedCode({ ...CORPUS.ready, collections: [] })).toBe('trunk_schema_unknown_field');
    expect(refusedCode({ ...CORPUS['state.part'], entries: [{ instanceId: 'i', x: 1 }] })).toBe(
      'trunk_schema_unknown_field',
    );
    const noServerTime = { ...CORPUS.hello } as Record<string, unknown>;
    delete noServerTime.serverTime;
    expect(refusedCode(noServerTime)).toBe('trunk_schema_missing_field');
    const noSig = { ...CORPUS.auth } as Record<string, unknown>;
    delete noSig.sig;
    expect(refusedCode(noSig)).toBe('trunk_schema_missing_field');
    const noSize = { ...CORPUS['term.opened'] } as Record<string, unknown>;
    delete noSize.size;
    expect(refusedCode(noSize)).toBe('trunk_schema_missing_field');
  });

  it('bounds the clause 17 handshake records', () => {
    expect(refusedCode({ ...CORPUS.hello, nonce: 'A'.repeat(21) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, nonce: 'A'.repeat(23) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, nonce: 'A'.repeat(21) + '=' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, meshId: 'm'.repeat(65) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, endpoint: 'w'.repeat(129) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, tenantId: 't'.repeat(65) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, serverTime: '2025-06-01T12:00:00.1234Z' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, protocolVersions: [] })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.hello, protocolVersions: ['trunk/1', 'trunk/2', 'trunk/3', 'trunk/4', 'trunk/5', 'trunk/6', 'trunk/7', 'trunk/8', 'trunk/9'] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS.hello, protocolVersions: ['v'.repeat(17)] })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.auth, nodeId: 'n'.repeat(37) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.auth, enrolmentRef: 'e'.repeat(37) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.auth, sig: 'A'.repeat(87) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.auth, sig: SIG_64B.slice(0, 86) + '-=' })).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({ ...CORPUS.auth, clientMeta: { clientVersion: 'h2a/0.27.0', platform: 'p'.repeat(33), arch: 'x64' } }),
    ).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({ ...CORPUS.auth, clientMeta: { clientVersion: 'h2a/0.27.0', platform: 'linux' } }),
    ).toBe('trunk_schema_missing_field');
    expect(
      refusedCode({ ...CORPUS.auth, clientMeta: { clientVersion: 'h2a/0.27.0', platform: 'linux', arch: 'x64', extra: 1 } }),
    ).toBe('trunk_schema_unknown_field');
  });

  it('bounds ready and the link maintenance records', () => {
    expect(refusedCode({ ...CORPUS.ready, linkGeneration: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ready, syncGeneration: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ready, stateSync: 'partial' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ready, stepUpRequired: 'no' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ready, expiryWarningDays: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ready, hardExpiresAt: '2025-06-01T12:00:00.1234Z' })).toBe('trunk_schema_bad_field');
    const noWarning = { ...CORPUS.ready } as Record<string, unknown>;
    delete noWarning.expiryWarningDays;
    accepted(noWarning);
    expect(refusedCode({ ...CORPUS.revoked, reason: 'owner' })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS.revoked, reason: 'proven-custody' });
    expect(refusedCode({ ...CORPUS.ping, probeId: 'A'.repeat(21) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ping, probeId: 'A'.repeat(23) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ping, probeId: 'A'.repeat(22) + '=' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.ping, probeId: 5 })).toBe('trunk_schema_bad_field');
    accepted(rec('ping', 0));
    accepted(rec('pong', 0, { probeId: NONCE }, 4));
  });

  it('bounds the authority sync records', () => {
    expect(refusedCode({ ...CORPUS['state.begin'], revocationCount: 4097 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.begin'], grantCount: 257 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.begin'], partCount: 273 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.begin'], stateRevision: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.part'], part: 272 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.part'], kind: 'mixed' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.part'], entries: [] })).toBe('trunk_schema_bad_field');
    const seventeen: Record<string, unknown>[] = [];
    for (let i = 0; i < 17; i += 1) seventeen.push({ instanceId: `i-${i}`, revokedAt: ISO, revokedBy: 'user' });
    expect(refusedCode({ ...CORPUS['state.part'], entries: seventeen })).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({ ...CORPUS['state.part'], entries: [{ instanceId: 'i'.repeat(37), revokedAt: ISO, revokedBy: 'user' }] }),
    ).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({ ...CORPUS['state.part'], entries: [{ instanceId: 'i-1', revokedAt: '2025-06-01T12:00:00.1234Z', revokedBy: 'user' }] }),
    ).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({ ...CORPUS['state.part'], entries: [{ instanceId: 'i-1', revokedAt: ISO, revokedBy: 'root' }] }),
    ).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({ ...CORPUS['state.part'], entries: [{ instanceId: 'i-1', revokedAt: ISO, revokedBy: 'user', extra: 1 }] }),
    ).toBe('trunk_schema_unknown_field');
    accepted(
      rec('state.part', 0, {
        syncGeneration: 1,
        part: 1,
        kind: 'grants',
        entries: [{ fromMeshId: 'mesh-a', fromTenantId: 'tenant-a', resourceKinds: ['sessions', 'steer'] }],
      }),
    );
    expect(
      refusedCode({
        ...CORPUS['state.part'],
        kind: 'grants',
        entries: [{ fromMeshId: 'm'.repeat(65), fromTenantId: 'tenant-a', resourceKinds: ['sessions'] }],
      }),
    ).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({
        ...CORPUS['state.part'],
        kind: 'grants',
        entries: [{ fromMeshId: 'mesh-a', fromTenantId: 'tenant-a', resourceKinds: ['z', 'a'] }],
      }),
    ).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({
        ...CORPUS['state.part'],
        kind: 'grants',
        entries: [{ fromMeshId: 'mesh-a', fromTenantId: 'tenant-a', resourceKinds: ['a', 'a'] }],
      }),
    ).toBe('trunk_schema_bad_field');
    expect(
      refusedCode({
        ...CORPUS['state.part'],
        kind: 'grants',
        entries: [
          {
            fromMeshId: 'mesh-a',
            fromTenantId: 'tenant-a',
            resourceKinds: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
          },
        ],
      }),
    ).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.end'], imageSha256: 'A'.repeat(64) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.end'], imageSha256: 'a'.repeat(63) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['state.end'], partCount: 273 })).toBe('trunk_schema_bad_field');
  });

  it('bounds enrol.lifecycle and refuses the removed reenrol-required kind', () => {
    accepted({ ...CORPUS['enrol.lifecycle'], kind: 'step-up-required' });
    accepted({ ...CORPUS['enrol.lifecycle'], kind: 'step-up-cleared' });
    accepted({ ...CORPUS['enrol.lifecycle'], kind: 'hard-expired' });
    expect(refusedCode({ ...CORPUS['enrol.lifecycle'], kind: 'reenrol-required' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['enrol.lifecycle'], daysRemaining: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['enrol.lifecycle'], reason: 'r'.repeat(65) })).toBe('trunk_schema_bad_field');
    const noHard = { ...CORPUS['enrol.lifecycle'] } as Record<string, unknown>;
    delete noHard.hardExpiresAt;
    expect(refusedCode(noHard)).toBe('trunk_schema_missing_field');
  });

  it('bounds the instance binding and propagation records', () => {
    expect(refusedCode({ ...CORPUS['instance.bind'], instancePublicKey: 'A'.repeat(43) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['instance.bind'], instanceFingerprint: 'AAAA-AAAA-AAAA-AAA' })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['instance.bind'], instanceFingerprint: 'aaaa-aaaa-aaaa-aaaa' })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['instance.bind'], bindNonce: 'A'.repeat(21) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['instance.bind'], sig: 'A'.repeat(87) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['instance.bound'], status: 'pending' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['instance.bound'], reason: 'x' })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS['instance.bound'], status: 'refused', reason: 'bad-signature' });
    expect(refusedCode({ ...CORPUS['instance.bound'], status: 'refused', reason: 'nope' })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['instance.revoked'], revokedBy: 'root' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['instance.revoked'], stateRevision: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.grant'], stateRevision: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.push'], xferId: 'x'.repeat(37) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.push'], resourceKind: 'r'.repeat(17) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.push'], resourceId: 'r'.repeat(65) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.push'], fromEnrolmentRef: 'e'.repeat(37) })).toBe('trunk_schema_bad_field');
    const bigMeta: Record<string, string> = {};
    for (let i = 0; i < 9; i += 1) bigMeta[`k${i}`] = 'v';
    expect(refusedCode({ ...CORPUS['prop.push'], meta: bigMeta })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.push'], meta: { ['k'.repeat(17)]: 'v' } })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.push'], meta: { k: 'v'.repeat(129) } })).toBe('trunk_schema_bad_field');
    const noMeta = { ...CORPUS['prop.push'] } as Record<string, unknown>;
    delete noMeta.meta;
    expect(refusedCode(noMeta)).toBe('trunk_schema_missing_field');
    accepted({ ...CORPUS['prop.push'], instanceId: 'inst-9' });
    expect(refusedCode({ ...CORPUS['prop.ack'], status: 'maybe' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['prop.ack'], reason: 'x' })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS['prop.ack'], status: 'refused', reason: 'quota-exceeded' });
    expect(refusedCode({ ...CORPUS['prop.ack'], status: 'refused', reason: 'nope' })).toBe('trunk_schema_bad_field');
  });

  it('bounds the catalogue records, rows and deltas', () => {
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [] })).toBe('trunk_schema_bad_field');
    const seventeenRows: Record<string, unknown>[] = [];
    for (let i = 0; i < 17; i += 1) seventeenRows.push(row({ sid: `sess-${i}` }));
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: seventeenRows })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], part: 32 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], catSeq: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], nodeId: 'n'.repeat(37) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], snapId: 's'.repeat(37) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ sid: 's'.repeat(37) })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ name: 'bad\u0000name' })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ name: 'x'.repeat(65) })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ workspaceLabel: 'x'.repeat(65) })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ cliHost: 'c'.repeat(17) })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ workStatus: 'w'.repeat(17) })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ terminalHost: 't'.repeat(9) })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ startedAt: '2025-06-01T12:00:00.1234Z' })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ instanceStatus: 'zombie' })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ instanceId: 'i'.repeat(37) })] })).toBe(
      'trunk_schema_bad_field',
    );
    expect(refusedCode({ ...CORPUS['cat.snapshot.part'], rows: [row({ extra: 1 })] })).toBe(
      'trunk_schema_unknown_field',
    );
    const noRows = { ...CORPUS['cat.snapshot.part'] } as Record<string, unknown>;
    delete noRows.rows;
    expect(refusedCode(noRows)).toBe('trunk_schema_missing_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.end'], partCount: 33 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.end'], totalRows: 513 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.snapshot.end'], truncatedRows: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['cat.delta'], removes: ['s'.repeat(37)] })).toBe('trunk_schema_bad_field');
    const sixteen: string[] = [];
    for (let i = 0; i < 16; i += 1) sixteen.push(`sess-${i}`);
    expect(refusedCode({ ...CORPUS['cat.delta'], upserts: [row()], removes: sixteen })).toBe(
      'trunk_schema_bad_field',
    );
    accepted({ ...CORPUS['cat.delta'], upserts: [], removes: sixteen });
  });

  it('round-trips the singleton gap immediately before a screen at K', () => {
    const k = 9398;
    const marker = rec('term.gap', 2, { fromSeq: k - 1, toSeq: k - 1 });
    const decoded = decodeTrunkFrame(encodeTrunkFrame(marker));
    expect(decoded).toEqual(marker);
    accepted(decoded);
  });

  it('bounds the terminal channel records', () => {
    expect(refusedCode({ ...CORPUS['term.open'], mode: 'both' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.open'], afterSeq: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.open'], afterSeq: 'null' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.open'], receivedSegBytes: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.open'], cols: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.open'], rows: 0 })).toBe('trunk_schema_bad_field');
    const noNodeId = { ...CORPUS['term.open'] } as Record<string, unknown>;
    delete noNodeId.nodeId;
    accepted(noNodeId);
    expect(refusedCode({ ...CORPUS.resume, generation: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.resume, incarnation: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.resume, lastAckedInSeq: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.resume, epoch: null, lastAckedInSeq: 5 })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS.resume, epoch: 3, lastAckedInSeq: 5 });
    expect(refusedCode({ ...CORPUS['term.in.sync'], epoch: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in.sync'], epoch: null })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in.synced'], evicted: 'yes' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in.synced'], syncedThroughInSeq: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.opened'], holderKind: 'alien' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.opened'], status: 's'.repeat(17) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.opened'], modePrefix: 'm'.repeat(65) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.opened'], controllerEpoch: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.opened'], size: { cols: 80, rows: 0 } })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.out'], dataB64: base64Of(16386) })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS['term.out'], dataB64: base64Of(16384) });
    expect(refusedCode({ ...CORPUS['term.out'], firstSeq: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.out'], lastSeq: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.gap'], fromSeq: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.gap'], fromSeq: 3, toSeq: 2 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in'], epoch: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in'], inSeq: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in'], ackThrough: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in'], origin: 'assistant' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in'], dataB64: base64Of(4097) })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS['term.in'], dataB64: base64Of(4096) });
    expect(refusedCode({ ...CORPUS['term.in.ack'], result: 'maybe' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.in.ack'], reason: 'r'.repeat(25) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.ctl'], action: 'steal' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.ctl'], action: 'acquire', epoch: 1 })).toBe('trunk_schema_unknown_field');
    expect(refusedCode({ ...CORPUS['term.ctl'], action: 'release' })).toBe('trunk_schema_missing_field');
    accepted({ ...CORPUS['term.ctl'], action: 'release', epoch: 1 });
    expect(refusedCode({ ...CORPUS['term.ctl.state'], state: 'granted-ish' })).toBe('trunk_schema_bad_field');
    const ctlStateBase = { ...CORPUS['term.ctl.state'] } as Record<string, unknown>;
    delete ctlStateBase.epoch;
    delete ctlStateBase.generation;
    delete ctlStateBase.incarnation;
    expect(refusedCode({ ...ctlStateBase, state: 'granted' })).toBe('trunk_schema_missing_field');
    expect(refusedCode({ ...ctlStateBase, state: 'granted', epoch: 1, generation: 1 })).toBe(
      'trunk_schema_missing_field',
    );
    expect(refusedCode({ ...ctlStateBase, state: 'released', epoch: 1 })).toBe('trunk_schema_unknown_field');
    accepted({ ...ctlStateBase, state: 'refused-recent-human' });
    expect(refusedCode({ ...CORPUS['term.resize'], cols: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.stop'], generation: 0 })).toBe('trunk_schema_bad_field');
    expect(refusedCode(rec('term.exit', 2, { sid: 'sess-1' }))).toBe('trunk_schema_missing_field');
    expect(refusedCode({ ...CORPUS['term.exit'], code: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['term.exit'], signal: 'SIGHUPEXX' })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS['term.exit'], code: 0, signal: 'SIGHUP' });
    expect(refusedCode({ ...CORPUS['term.close'], extra: 1 })).toBe('trunk_schema_unknown_field');
  });

  it('bounds credit, err and the structured-channel records', () => {
    expect(refusedCode({ ...CORPUS.credit, sendLimitSeq: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.credit, receivedThroughBytes: 1.5 })).toBe('trunk_schema_bad_field');
    const noLimit = { ...CORPUS.credit } as Record<string, unknown>;
    delete noLimit.sendLimitBytes;
    expect(refusedCode(noLimit)).toBe('trunk_schema_missing_field');
    expect(refusedCode({ ...CORPUS.err, code: 'Bad_Code' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.err, code: '' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.err, code: 'a'.repeat(65) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.err, code: '-abc' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS.err, retryable: 'yes' })).toBe('trunk_schema_bad_field');
    const noRetryable = { ...CORPUS.err } as Record<string, unknown>;
    delete noRetryable.retryable;
    expect(refusedCode(noRetryable)).toBe('trunk_schema_missing_field');
    const noServerTime = { ...CORPUS.err } as Record<string, unknown>;
    delete noServerTime.serverTime;
    accepted(noServerTime);
    expect(refusedCode({ ...CORPUS['sx.event'], producer: 'p'.repeat(17) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['sx.event'], cliSeq: -1 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['sx.event'], kind: 'k'.repeat(33) })).toBe('trunk_schema_bad_field');
    accepted({ ...CORPUS['sx.event'], payload: 'x'.repeat(24574) });
    expect(refusedCode({ ...CORPUS['sx.event'], payload: 'x'.repeat(24575) })).toBe('trunk_schema_bad_size');
    expect(refusedCode({ ...CORPUS['sx.input'], inputId: 'i'.repeat(65) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['sx.input'], text: 7 })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['sx.permission'], decision: 'maybe' })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['sx.permission'], argsDigest: 'A'.repeat(64) })).toBe('trunk_schema_bad_field');
    expect(refusedCode({ ...CORPUS['sx.permission'], argsDigest: 'a'.repeat(63) })).toBe('trunk_schema_bad_field');
  });

  it('applies the per-type encoded wire guard inside schema validation before application', () => {
    // §7.1 caps the whole sx.input record at 8 192 encoded bytes; there is
    // no field-level text margin, so an 8 000-byte text inside a legal
    // record is accepted and only a record above the cap is refused.
    accepted({ ...CORPUS['sx.input'], text: 'x'.repeat(8000) });
    expect(refusedCode({ ...CORPUS['sx.input'], text: 'x'.repeat(9000) })).toBe('trunk_schema_bad_size');
    // An x- forward-compat record above the day-1 bound is refused too.
    expect(refusedCode({ v: 1, t: 'x-future', ch: 0, s: 0, blob: 'x'.repeat(9000) })).toBe('trunk_schema_bad_size');
    accepted({ v: 1, t: 'x-future', ch: 0, s: 0, blob: 'x'.repeat(100) });
  });
});

// NEW-4: §7.1 gives term.out (and the step-2 sx.event) the full 32 768-byte
// trunk bound while every other day-1 record stays inside 8 192 encoded
// bytes; the raised cap is asserted here, not merely documented in wire.ts.
describe('RM-C §7.1 per-type encoded byte caps', () => {
  it('raises the encoded cap only for term.out and sx.event', () => {
    expect(TRUNK_RECORD_MAX_BYTES).toBe(32768);
    expect(TRUNK_DAY1_RECORD_MAX_BYTES).toBe(8192);
    expect(trunkRecordMaxEncodedBytes('term.out')).toBe(TRUNK_RECORD_MAX_BYTES);
    expect(trunkRecordMaxEncodedBytes('sx.event')).toBe(TRUNK_RECORD_MAX_BYTES);
    for (const type of [
      'hello', 'ready', 'auth', 'activated', 'cat.snapshot', 'cat.delta', 'cat.end',
      'term.opened', 'term.in', 'term.in.ack', 'term.in.synced', 'term.gap', 'term.synced',
      'sx.input', 'resume', 'ping', 'pong', 'x-future', '',
    ]) {
      expect(trunkRecordMaxEncodedBytes(type)).toBe(TRUNK_DAY1_RECORD_MAX_BYTES);
    }
  });

  it('accepts a term.out at the 16 KiB raw chunk limit under its own cap', () => {
    const maxTermOut = { ...CORPUS['term.out'], dataB64: base64Of(16384) };
    const bytes = trunkRecordJcsBytes(maxTermOut);
    // Proof the cap is load-bearing: this legal record is above the day-1
    // bound a non-term.out type would be refused at.
    expect(bytes.length).toBeGreaterThan(TRUNK_DAY1_RECORD_MAX_BYTES);
    expect(bytes.length).toBeLessThanOrEqual(TRUNK_RECORD_MAX_BYTES);
    accepted(maxTermOut);
  });
});
