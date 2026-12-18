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
const locked = { read: () => ({ disposition: 'failed' as const, rows: [], codes: ['key_unavailable' as const] }) };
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
