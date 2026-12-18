import { expect, it } from 'vitest';
import type { InventoryIssueV1, InventoryRowV1 } from '@sentropic/llm-mesh/inventory';
import { createClusterMeshModules } from '../src/modules/registry.js';

type Code = InventoryIssueV1['code'];
const observedAt = 123;
function row(providerId: InventoryRowV1['providerId'], ordinal: number): InventoryRowV1 {
  return {
    accountRef: `local:S1:${ordinal}`, sourceRef: 'S1', ephemeral: true, label: `S1/${ordinal}`,
    providerId, targetProviderId: null, state: 'disabled', health: 'unknown', observedAt,
    origins: [{ nodeRef: 'local', sourceRef: 'S1', kind: 'local_mesh', method: 'unknown', observedAt }],
    enrolledAt: 0, updatedAt: null, cooldownUntil: null, rateLimitUntil: null, explicitRetryUntil: null,
    quotas: null, links: null, lastAttemptAt: null, lastUsedAt: null,
  };
}
const answered = (rows: InventoryRowV1[] = [], ...codes: Code[]) =>
  ({ read: () => ({ disposition: 'answered' as const, rows, codes }) });
const failed = (code: Code) => ({ read: () => ({ disposition: 'failed' as const, rows: [], codes: [code] }) });
const locked = failed('key_unavailable');
const empty = { read: () => ({ disposition: 'empty' as const, rows: [], codes: [] }) };

async function list(sources: (ReturnType<typeof answered> | typeof locked | typeof empty)[], reconciled = true) {
  const { createAccountInventoryV1 } = await import('../src/account-inventory/index.js');
  return createAccountInventoryV1({
    modules: createClusterMeshModules(), authorizeLocal: () => true, clock: () => observedAt,
    bindLocal: () => ({ basis: reconciled ? 'configured' : 'implicit', reconciled, discoveryCodes: [], sources }),
  }).list('local');
}

it('stopped_gateway_ten_rows_still_partial', async () => {
  const providers = ['mistral-vibe', 'mistral-vibe', 'mistral-vibe', 'claude-code', 'claude-code',
    'claude-code', 'claude-code', 'codex', 'muse', 'cloud-code'] as const;
  const rows = providers.map((provider, i) => row(provider, i + 1));
  expect(await list([answered(rows)], false)).toEqual({
    version: 1, scope: 'local', observedAt, completeness: 'partial', continuation: null, staleRows: [],
    coverage: { basis: 'implicit', reconciled: false, expected: 1, answered: 1, affected: 0, current: 10, stale: 0 },
    sources: [{ nodeRef: 'local', sourceRef: 'S1', name: 'S1', kind: 'local_mesh', state: 'ok', observedAt }],
    issues: [{ stage: 'discovery', code: 'manifest_incomplete', sourceRef: null, observedAt, retryable: false }],
    rows: [3, 4, 5, 6, 9, 7, 0, 1, 2, 8].map(i => rows[i]),
  });
});

it('all_locked_is_unavailable', async () => {
  expect(await list([locked, locked])).toMatchObject({
    completeness: 'unavailable', rows: [], coverage: { expected: 2, answered: 0, affected: 2 },
    issues: ['S1', 'S2'].map(sourceRef => ({ sourceRef, stage: 'store', code: 'key_unavailable' })),
  });
  expect((await list([empty, locked])).completeness).toBe('unavailable');
  expect((await list([answered(), locked])).completeness).toBe('partial');
  expect((await list([empty], false)).completeness).toBe('partial');
});

it('unknown_scope_is_one_gap', async () => {
  const gap = 'unbound_scope_present';
  expect(await list([answered([], gap, gap), answered([], gap)])).toMatchObject({
    completeness: 'partial', coverage: { expected: 2, answered: 2, current: 0, affected: 2 },
    issues: [{ stage: 'discovery', code: gap, sourceRef: null, observedAt, retryable: false }],
  });
});

it('rejects invalid source outcomes without leaking them or losing the next source', async () => {
  const canary = 'PRIVATE_CANARY';
  const forged = { ...row('muse', 8), label: canary, accountRef: canary, origins: [canary], extra: canary };
  const result = await list([
    { read() { throw new Error(canary); } },
    answered([row('codex', 1)], canary as Code),
    answered([{ ...row('other', 1), enrolledAt: Infinity }]),
    answered([{ ...row('other', 1), providerId: canary } as never]),
    answered([forged as never]),
  ]);
  expect(JSON.stringify(result)).not.toContain(canary);
  expect(result.coverage).toMatchObject({ expected: 5, answered: 1, affected: 4, current: 1 });
  expect(result.issues.map(i => [i.code, i.retryable])).toEqual([
    ['store_unreadable', true], ...Array(3).fill(['invalid_snapshot', false]),
  ]);
  expect(result.rows[0]).toMatchObject({ label: 'S5/1', accountRef: 'local:S5:1', origins: [{ sourceRef: 'S5' }] });
});

it('reads serially and preserves numeric ordinals across independent sources', async () => {
  const calls: number[] = [];
  const sources = Array.from({ length: 10 }, () => ({
    async read(source: number, at: number) {
      expect(at).toBe(observedAt);
      expect(calls).toHaveLength(source - 1);
      await Promise.resolve();
      calls.push(source);
      return answered(Array.from({ length: 11 }, (_, i) => row('muse', i + 1))).read();
    },
  }));
  const { createAccountInventoryV1 } = await import('../src/account-inventory/index.js');
  const service = createAccountInventoryV1({
    modules: createClusterMeshModules(), clock: () => observedAt, authorizeLocal: () => true,
    bindLocal: () => ({ basis: 'configured', reconciled: true, sources, discoveryCodes: [] }),
  });
  const result = await service.list('local');
  expect(result.completeness).toBe('complete');
  expect(result.rows.map(r => r.label)).toEqual(calls.flatMap(n =>
    Array.from({ length: 11 }, (_, i) => `S${n}/${i + 1}`)));
  expect(result.coverage).toMatchObject({ expected: 10, answered: 10, current: 110, affected: 0 });
});

it('refuses wrong Node versions, absent readers and rejected loads before binding', async () => {
  const { createAccountInventoryV1 } = await import('../src/account-inventory/index.js');
  const node = { ACCOUNT_INVENTORY_VERSION: 1, readLocalSourceHintsV1() {}, readEnrollmentMetadataV1() {} };
  for (const value of [{ ...node, ACCOUNT_INVENTORY_VERSION: 2 }, { ...node, readLocalSourceHintsV1: null },
    { ...node, readEnrollmentMetadataV1: null }, null]) {
    let bound = false;
    const result = await createAccountInventoryV1({
      modules: { ...createClusterMeshModules(), async load() {
        if (!value) throw Error('PRIVATE_CANARY');
        return value;
      } },
      authorizeLocal: () => true, clock: () => observedAt,
      bindLocal() { bound = true; throw Error(); },
    }).list('local');
    expect(bound).toBe(false);
    expect(result).toMatchObject({ completeness: 'unavailable', rows: [], issues: [{ code: 'service_unavailable' }] });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
  }
});

it('keeps a failed binding and an unstable revision visible beside verified records', async () => {
  const result = await list([
    failed('binding_conflict'), failed('revision_changed'),
    answered([row('other', 1)], 'record_invalid', 'record_invalid'),
  ]);
  expect(result.completeness).toBe('partial');
  expect(result.coverage).toMatchObject({ expected: 3, answered: 1, current: 1, affected: 3 });
  expect(result.sources.map(s => s.state)).toEqual(['unbound', 'unreadable', 'partial']);
  expect(result.issues.map(i => [i.code, i.retryable])).toEqual([
    ['binding_conflict', false], ['revision_changed', true], ['record_invalid', false],
  ]);
});
