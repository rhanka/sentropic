import '../../modules/topology-guard.js';
import type { ClusterMeshModules } from '../../modules/contracts.js';
export async function loadAccountInventory(modules: ClusterMeshModules) {
  try {
    const leaf = await modules.load('llm-account-inventory') as typeof import('../../account-inventory/index.js');
    if (leaf.ACCOUNT_INVENTORY_VERSION === 1 && typeof leaf.createAccountInventoryV1 === 'function') return leaf;
  } catch { /* Keep installation details private. */ }
  throw new Error('service_unavailable');
}
