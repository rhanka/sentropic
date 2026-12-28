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
