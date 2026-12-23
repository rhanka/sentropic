import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PKG_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

function packAndExtract(): { root: string; consumerDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'llm-gateway-packed-'));
  const packDir = join(root, 'pack');
  const consumerDir = join(root, 'consumer');
  const pkgTarget = join(consumerDir, 'node_modules', '@sentropic', 'llm-gateway');
  mkdirSync(packDir, { recursive: true });
  mkdirSync(join(consumerDir, 'node_modules', '@sentropic'), { recursive: true });
  execFileSync('npm', ['pack', '--pack-destination', packDir, '--loglevel=error'], { cwd: PKG_DIR });
  const tgz = readdirSync(packDir).find((name) => name.endsWith('.tgz'));
  if (!tgz) throw new Error('npm pack did not produce a tarball');
  mkdirSync(pkgTarget, { recursive: true });
  execFileSync('tar', ['-xzf', join(packDir, tgz), '-C', pkgTarget, '--strip-components=1']);
  symlinkSync(join(PKG_DIR, 'node_modules', 'hono'), join(consumerDir, 'node_modules', 'hono'));
  symlinkSync(join(PKG_DIR, 'node_modules', '@sentropic', 'llm-mesh'), join(consumerDir, 'node_modules', '@sentropic', 'llm-mesh'));
  writeFileSync(join(consumerDir, 'package.json'), JSON.stringify({ name: 'packed-consumer', type: 'module', private: true }));
  return { root, consumerDir };
}

describe('llm-gateway packed tarball exports', () => {
  it('resolves ./caller-auth/service-auth and ./native-lifecycle from packed tarball', () => {
    const { root, consumerDir } = packAndExtract();
    try {
      const script = [
        "import assert from 'node:assert/strict';",
        "const serviceAuth = await import('@sentropic/llm-gateway/caller-auth/service-auth');",
        "const authAlias = await import('@sentropic/llm-gateway/auth');",
        "const lifecycle = await import('@sentropic/llm-gateway/native-lifecycle');",
        "assert.equal(typeof serviceAuth.ServiceAuthVerifyToken, 'function');",
        'assert.equal(serviceAuth.ServiceAuthVerifyToken, authAlias.ServiceAuthVerifyToken);',
        "assert.equal(typeof lifecycle.finalizeNativeObservation, 'function');",
        "assert.equal(typeof lifecycle.nativeLifecycle, 'function');",
        "const result = await lifecycle.finalizeNativeObservation(undefined, {});",
        "assert.deepEqual(result, { kind: 'absent' });",
      ].join('\n');
      execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: consumerDir });
      expect(true).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
