import { afterEach, describe, expect, it, vi } from 'vitest';
import { productServerSnapshot, registerProductHealth } from '../../src/services/product/server-snapshot';

describe('product server snapshot', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('requires live health and exposes only a normalized cluster UUIDv4', () => {
    expect(productServerSnapshot).toThrow('Product health is not registered');
    registerProductHealth(() => ({ generation: { generationId: 'runtime' }, modules: [] }));
    for (const value of [undefined, '', 'invalid', '538dc9f2-c423-1ae6-ab92-0d42e16c1140']) {
      vi.stubEnv('SENTROPIC_CLUSTER_ID', value);
      expect(productServerSnapshot().clusterId).toBeNull();
    }
    const clusterId = '538dc9f2-c423-4ae6-ab92-0d42e16c1140';
    vi.stubEnv('SENTROPIC_CLUSTER_ID', ` ${clusterId} `);
    expect(productServerSnapshot()).toMatchObject({ clusterId, runtimeGenerationId: 'runtime' });
  });
});
