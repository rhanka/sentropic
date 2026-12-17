import { PRODUCT_API_VERSION } from './envelope';
import { productClusterId } from './cluster-id';
import type { ProductDoctorServer } from './doctor';

// The application owns the live health projection. Defer reading it until
// invocation so MCP and HTTP always observe the same cutover generation.
type HealthSnapshot = {
  generation: { generationId: string };
  modules: ProductDoctorServer['modules'];
};
let health: (() => HealthSnapshot) | undefined;

export const registerProductHealth = (snapshot: () => HealthSnapshot): void => {
  health = snapshot;
};

export const productServerSnapshot = (): ProductDoctorServer => {
  if (!health) throw new Error('Product health is not registered');
  const { generation, modules } = health();
  return {
    apiVersion: PRODUCT_API_VERSION,
    clusterId: productClusterId(process.env.SENTROPIC_CLUSTER_ID),
    runtimeGenerationId: generation.generationId,
    modules,
  };
};
