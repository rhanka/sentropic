import { expect, expectTypeOf, it } from 'vitest';
import type { AccountInventoryV1 } from '../src/inventory.js';

const storedAt = '2026-11-15T01:02:03.000Z';
const observedAt = Date.parse(storedAt);
const ownerScopeRef = 'cli:example';
const context = { ownerScopes: [ownerScopeRef], observedAt, source: 2, ordinal: 3 };
const claim = (accountId: string) => ({ v: 1, accountId, ownerScopeRef });
const record = (accountId: string, providerId = 'muse', status = 'active') => ({
  accountId, providerId, status, createdAt: storedAt, updatedAt: storedAt,
  account: { accountId, ownerScopeRef, transportProviderId: providerId, status },
});
const json = JSON.stringify;

it('v1_projects_utc_milliseconds_from_stored_iso_instants', async () => {
  const { classifyEnrollment } = await import('../src/inventory-metadata.js');
  type Row = AccountInventoryV1['rows'][number];
  expectTypeOf<AccountInventoryV1['observedAt']>().toEqualTypeOf<number>();
  expectTypeOf<AccountInventoryV1['sources'][number]['observedAt']>().toEqualTypeOf<number | null>();
  expectTypeOf<AccountInventoryV1['issues'][number]['observedAt']>().toEqualTypeOf<number>();
  expectTypeOf<Row['observedAt']>().toEqualTypeOf<number>();
  expectTypeOf<Row['origins'][number]['observedAt']>().toEqualTypeOf<number>();
  expectTypeOf<Row['enrolledAt']>().toEqualTypeOf<number | null>();
  expectTypeOf<Row['updatedAt']>().toEqualTypeOf<number | null>();
  const pub = { ...record('a'), createdAt: '1970-01-01T00:00:00.000Z', updatedAt: '1970-01-01T00:00:01.234Z' };
  const read = (enrollmentCompletedAt?: string) => classifyEnrollment('a',
    json({ ...pub, account: { ...pub.account, enrollmentCompletedAt } }), null, null, context);
  expect(read()).toMatchObject({ enrolledAt: 0, updatedAt: 1234, observedAt, origins: [{ observedAt }] });
  expect(read('1970-01-01T00:00:00.567Z')).toMatchObject({ enrolledAt: 567, updatedAt: 1234 });
});

it('v1_rejects_extra_output_and_unknown_codes', async () => {
  const { ACCOUNT_INVENTORY_VERSION, inventoryCodes } = await import('../src/inventory.js');
  expect(ACCOUNT_INVENTORY_VERSION).toBe(1);
  expect(inventoryCodes).toStrictEqual({
    discovery: ['unsupported_platform', 'manifest_incomplete', 'manifest_invalid', 'manifest_untrusted',
      'unbound_scope_present', 'binding_conflict', 'source_unbound'],
    store: ['store_missing', 'store_unreadable', 'key_reference_missing', 'key_unavailable',
      'index_missing', 'index_invalid'],
    record: ['record_invalid', 'owner_conflict', 'legacy_owner_ambiguous', 'tombstone_invalid', 'revision_changed'],
    collection: ['incomplete', 'cancelled'],
    service: ['denied', 'service_unavailable', 'invalid_snapshot'],
  });
  type Issue = AccountInventoryV1['issues'][number];
  type Row = AccountInventoryV1['rows'][number];
  expectTypeOf<keyof Row>().toEqualTypeOf<
    'accountRef' | 'sourceRef' | 'ephemeral' | 'providerId' | 'targetProviderId' | 'label' | 'origins' |
    'enrolledAt' | 'updatedAt' | 'state' | 'health' | 'observedAt' | 'cooldownUntil' | 'rateLimitUntil' |
    'explicitRetryUntil' | 'quotas' | 'links' | 'lastAttemptAt' | 'lastUsedAt'
  >();
  expectTypeOf<keyof Row['origins'][number]>().toEqualTypeOf<
    'nodeRef' | 'sourceRef' | 'kind' | 'method' | 'observedAt'
  >();
  expectTypeOf<keyof Issue>().toEqualTypeOf<'sourceRef' | 'stage' | 'code' | 'observedAt' | 'retryable'>();
  expectTypeOf<keyof AccountInventoryV1['coverage']>().toEqualTypeOf<
    'basis' | 'reconciled' | 'expected' | 'answered' | 'affected' | 'current' | 'stale'
  >();
  expectTypeOf<keyof AccountInventoryV1['sources'][number]>().toEqualTypeOf<
    'nodeRef' | 'sourceRef' | 'name' | 'kind' | 'observedAt' | 'state'
  >();
  expect(Object.isFrozen(inventoryCodes)).toBe(true);
  expect(Object.values(inventoryCodes).every(codes => Object.isFrozen(codes))).toBe(true);
  expectTypeOf<keyof AccountInventoryV1>().toEqualTypeOf<
    'version' | 'scope' | 'observedAt' | 'completeness' | 'coverage' | 'sources' |
    'issues' | 'rows' | 'staleRows' | 'continuation'
  >();
  expectTypeOf<'unknown_code'>().not.toMatchTypeOf<Issue['code']>();
  expectTypeOf<Extract<Issue, { code: 'owner_conflict' }>['retryable']>().toEqualTypeOf<false>();
  expectTypeOf<Extract<Issue, { code: 'revision_changed' }>['retryable']>().toEqualTypeOf<boolean>();
  expectTypeOf<'denied'>().not.toMatchTypeOf<Extract<Issue, { stage: 'store' }>['code']>();
});

it('broken_claim_or_tombstone_preserves_siblings', async () => {
  const { parseInventoryIndex, classifyEnrollment } = await import('../src/inventory-metadata.js');
  const index = parseInventoryIndex(json(['a', false, 'b', 'c', 'a', ' ', 'd']));
  expect(index).toStrictEqual({ ids: ['a', 'b', 'c', 'd'], code: 'index_invalid' });
  const results = index.ids!.map(id => classifyEnrollment(id, json(record(id)),
    id === 'b' ? '{' : json(claim(id)), id === 'c' ? 'null' : null, context));
  expect(results.map(result => typeof result === 'object' ? result?.providerId : result))
    .toEqual(['muse', 'owner_conflict', 'tombstone_invalid', 'muse']);
});

it('muse_hash_and_label_canaries_never_escape', async () => {
  const { classifyEnrollment } = await import('../src/inventory-metadata.js');
  const id = 'acct_muse_0123456789ab';
  const label = '\x1b[31mseat-canary@example.invalid';
  const pub = record(id);
  const raw = json({ ...pub, accountLabel: label, private: label, account: {
    ...pub.account, accountLabel: label, metadata: { project: label }, headers: { extra: label },
    targetProviderId: label, lastError: label,
  } });
  expect(classifyEnrollment(id, raw, null, null, context)).toStrictEqual({
    accountRef: 'local:S2:3', sourceRef: 'S2', label: 'S2/3', ephemeral: true,
    providerId: 'muse', targetProviderId: null, state: 'active', health: 'unknown', observedAt,
    origins: [{ nodeRef: 'local', sourceRef: 'S2', kind: 'local_mesh', method: 'unknown', observedAt }],
    enrolledAt: observedAt, updatedAt: observedAt, cooldownUntil: null, rateLimitUntil: null,
    explicitRetryUntil: null, quotas: null, links: null, lastAttemptAt: null, lastUsedAt: null,
  });
});

it('distinguishes a damaged index from an empty source and deduplicates exact IDs only', async () => {
  const { parseInventoryIndex } = await import('../src/inventory-metadata.js');
  expect(parseInventoryIndex(null)).toEqual({ ids: null, code: 'index_missing' });
  for (const raw of ['null', '{', 'false', '{}', '"canary"']) {
    expect(parseInventoryIndex(raw)).toEqual({ ids: null, code: 'index_invalid' });
  }
  expect(parseInventoryIndex('[]')).toEqual({ ids: [], code: null });
  expect(parseInventoryIndex(json(['A', 'a', 'A', ' a']))).toEqual({ ids: ['A', 'a', ' a'], code: null });
});

it('accepts only an exact same-owner replacement and independently validates removal', async () => {
  const { classifyEnrollment } = await import('../src/inventory-metadata.js');
  const removed = { ...claim('a'), removedAt: storedAt };
  const replacement = { ...record('a'), removalBarrierRef: storedAt };
  const read = (pub: string | null, tombstone = json(removed)) =>
    classifyEnrollment('a', pub, null, tombstone, context);
  expect(read(null)).toBeNull();
  expect(read(json(record('a')))).toBeNull();
  expect(classifyEnrollment('a', json(record('a')), '{', json(removed), context)).toBe('owner_conflict');
  expect(read(json({ ...replacement, removalBarrierRef: '2026-11-15T01:02:03.001Z' }))).toBeNull();
  expect(read(json(replacement))).toMatchObject({ providerId: 'muse' });
  expect(read(json(replacement), json({ ...removed, ownerScopeRef: 'former' }))).toBe('owner_conflict');
  for (const patch of [{ v: 0 }, { ownerScopeRef: ' ' }, { accountId: 'b' }, { removedAt: 'bad' }]) {
    expect(read(null, json({ ...removed, ...patch }))).toBe('tombstone_invalid');
  }
});

it('requires exact binding and never uses a legacy mapping to override a claim', async () => {
  const { classifyEnrollment } = await import('../src/inventory-metadata.js');
  const cloud = record('a', 'cloud-code');
  const raw = json({ ...cloud, account: { transportProviderId: 'cloud-code', targetProviderId: 'gemini' } });
  const bound = { ...context, legacyCloudCodeOwner: ownerScopeRef };
  const read = (proof: string | null) => classifyEnrollment('a', raw, proof, null, bound);
  expect(classifyEnrollment('a', raw, null, null, context)).toBe('legacy_owner_ambiguous');
  expect(read(null)).toMatchObject({ providerId: 'cloud-code', targetProviderId: 'gemini' });
  expect(read(json({ ...claim('a'), ownerScopeRef: ownerScopeRef + '-old' }))).toBe('unbound_scope_present');
  for (const proof of [null, claim('b'), { ...claim('a'), v: 2 }, { ...claim('a'), ownerScopeRef: ' ' }]) {
    expect(read(json(proof))).toBe('owner_conflict');
  }
  const conflict = json({ ...claim('a'), ownerScopeRef: 'foreign' });
  expect(classifyEnrollment('a', json(cloud), conflict, null, bound)).toBe('owner_conflict');
});

it('rejects malformed public metadata, ambiguous completion and invalid observation context', async () => {
  const { classifyEnrollment } = await import('../src/inventory-metadata.js');
  const pub = record('a');
  const nested = (patch: object) => json({ ...pub, account: { ...pub.account, ...patch } });
  for (const raw of [null, '{', '[]', json(record('b')), nested({ accountId: 'b' }),
    nested({ ownerScopeRef: undefined }), json({ ...pub, createdAt: undefined }), json({ ...pub, updatedAt: undefined }),
    nested({ transportProviderId: 'codex' }), nested({ status: 'pending' }),
    json({ ...pub, createdAt: '2026-02-30T00:00:00.000Z' }), json({ ...pub, updatedAt: 'yesterday' }),
    nested({ enrollmentCompletedAt: 1 }), json(record('a', 'muse', 'canary'))]) {
    expect(classifyEnrollment('a', raw, null, null, context)).toBe('record_invalid');
  }
  for (const patch of [{ source: 0 }, { ordinal: NaN }, { observedAt: NaN }, { observedAt: Infinity },
    { observedAt: 0.5 }, { observedAt: 8_640_000_000_000_001 }, { observedAt: storedAt as unknown as number }]) {
    expect(classifyEnrollment('a', json(pub), null, null, { ...context, ...patch })).toBe('record_invalid');
  }
});

it('preserves completed states and assigns dense references across unfamiliar transports', async () => {
  const { classifyEnrollment } = await import('../src/inventory-metadata.js');
  const kept = ['active', 'disabled', 'reauth_required', 'cooldown', 'idle', 'exhausted'];
  const rows = [];
  for (const status of ['pending', ...kept, 'disconnected', 'canary', 'removed']) {
    const pub = record(status, 'private-provider', status);
    const raw = json({ ...pub, account: { ...pub.account, enrollmentCompletedAt: storedAt } });
    const result = classifyEnrollment(status, raw, null, null, { ...context, ordinal: rows.length + 1 });
    if (result !== null) {
      if (typeof result === 'string') throw new Error(result);
      rows.push(result);
    }
  }
  expect(rows.map(row => row.state)).toEqual([...kept, 'unknown']);
  expect(rows.map(row => row.label)).toEqual(rows.map((_, i) => 'S2/' + (i + 1)));
  expect(rows.every(row => row.providerId === 'other')).toBe(true);
  expect(json(rows)).not.toMatch(/canary|private-provider/);
});
