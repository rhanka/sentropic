// Run beside the extracted cluster-mesh and llm-mesh archives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClusterMeshModules } from '@sentropic/cluster-mesh';

test('packed_inventory_leaf_is_registry_service', async () => {
  const id = 'llm-account-inventory';
  const modules = createClusterMeshModules();
  const { loadAccountInventory } = await import('@sentropic/cluster-mesh/loaders/account-inventory');
  assert.equal(modules.snapshot()[id].state, 'unprobed');
  const calls = [];
  const leaf = await loadAccountInventory({
    ...modules, load(key) { calls.push(key); return modules.load(key); },
  });
  assert.deepEqual(calls, [id]);
  assert.equal(leaf, await import('@sentropic/cluster-mesh/account-inventory'));
  assert.equal(leaf.ACCOUNT_INVENTORY_VERSION, 1);
  let reads = 0;
  const service = leaf.createAccountInventoryV1({
    modules, authorizeLocal: value => value === 'local', clock: () => 123,
    bindLocal: () => ({
      basis: 'configured', reconciled: true, discoveryCodes: [],
      sources: [{ read() { reads++; return { disposition: 'answered', rows: [], codes: [] }; } }],
    }),
  });
  assert.equal((await service.list('remote')).issues[0].code, 'denied');
  assert.equal(modules.snapshot()['llm-mesh/node'].state, 'unprobed');
  assert.equal(reads, 0);
  assert.equal((await service.list('local')).completeness, 'complete');
  assert.equal(reads, 1);
  assert.equal(modules.snapshot()['llm-mesh/node'].state, 'loaded');
  assert.equal(modules.snapshot().gateway.state, 'unprobed');
  await assert.rejects(loadAccountInventory(createClusterMeshModules({ disabled: [id] })));
  for (const invalid of [{}, { ...leaf, ACCOUNT_INVENTORY_VERSION: 2 }]) {
    await assert.rejects(loadAccountInventory({ load: async () => invalid }), /service_unavailable/);
  }
});
