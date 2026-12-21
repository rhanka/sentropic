// Shared Node test loader hook for child processes importing cluster-mesh .ts
// sources directly (Node 26 removed --experimental-transform-types, and some
// sources use TypeScript parameter properties rejected by strip-only mode).
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const ts = createRequire(import.meta.url)('typescript');

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.endsWith('.js') && specifier.startsWith('.')) {
        return next(`${specifier.slice(0, -3)}.ts`, context);
      }
      throw error;
    }
  },
  load(url, context, next) {
    if (url.startsWith('file://') && /\.ts(?:\?|$)/.test(url)) {
      const filePath = fileURLToPath(url.split('?')[0]);
      const raw = readFileSync(filePath, 'utf8');
      const { outputText } = ts.transpileModule(raw, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          sourceMap: false,
        },
      });
      return { format: 'module', shortCircuit: true, source: outputText };
    }
    return next(url, context);
  },
});
