import { expect, expectTypeOf, it } from 'vitest';
import type { AccountInventoryV1 } from '../src/inventory.js';

const observedAt = '2026-11-15T01:02:03.000Z';
const ownerScopeRef = 'cli:example';
const context = { ownerScopes: [ownerScopeRef], observedAt, source: 2, ordinal: 3 };
const claim = (accountId: string) => ({ v: 1, accountId, ownerScopeRef });
const record = (accountId: string, providerId = 'muse', status = 'active') => ({
  accountId, providerId, status, createdAt: observedAt, updatedAt: observedAt,
  account: { accountId, ownerScopeRef, transportProviderId: providerId, status },
});
const json = JSON.stringify;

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
  expectTypeOf<keyof AccountInventoryV1>().toEqualTypeOf<
    'version' | 'scope' | 'observedAt' | 'completeness' | 'coverage' | 'sources' |
    'issues' | 'rows' | 'staleRows' | 'continuation'
  >();
  expectTypeOf<'unknown_code'>().not.toMatchTypeOf<Issue['code']>();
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
  const id = 'muse-0123456789abcdef';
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
