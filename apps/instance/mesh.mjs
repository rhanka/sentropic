import { registerHooks } from 'node:module';

// The mesh uses emitted .js specifiers. Limit source resolution to its own imports.
const root = new URL('../../packages/cluster-mesh/src/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context);
    }
    return next(specifier, context);
  }
});
export const [{ createClusterMeshRuntime }, { createClusterMeshPlugin }, { createClusterMeshUpgradeBridge }] =
  await Promise.all([
    import('../../packages/cluster-mesh/src/runtime/generation.ts'),
    import('../../packages/cluster-mesh/src/hono/plugin.ts'),
    import('../../packages/cluster-mesh/src/hono/upgrade-bridge.ts'),
  ]);
