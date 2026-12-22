/**
 * Compile the real remote-agent sources with the package's own tsconfig, so a
 * spec can run them in separate Node processes. The CI test lane has no built
 * dist. Returns the emitted `remote-agent` directory.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REMOTE_AGENT = 'workstation/local/h2a/runtime/remote-agent';

export function emitRemoteAgent(outDir: string): string {
  const config = ts.readConfigFile(join(packageRoot, 'tsconfig.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageRoot);
  ts.createProgram([join(packageRoot, 'src', REMOTE_AGENT, 'index.ts')], {
    ...parsed.options,
    outDir,
    rootDir: join(packageRoot, 'src'),
    declaration: false,
    declarationMap: false,
    sourceMap: false,
    noEmit: false,
    noEmitOnError: false,
    incremental: false,
    composite: false,
  }).emit();
  const emitted = join(outDir, REMOTE_AGENT);
  if (!existsSync(join(emitted, 'index.js'))) throw new Error('remote-agent was not emitted');
  return emitted;
}
