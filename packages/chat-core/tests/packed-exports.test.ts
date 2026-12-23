import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PKG_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

function packAndExtract(): { root: string; consumerDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'chat-core-packed-'));
  const packDir = join(root, 'pack');
  const consumerDir = join(root, 'consumer');
  const pkgTarget = join(consumerDir, 'node_modules', '@sentropic', 'chat-core');
  mkdirSync(packDir, { recursive: true });
  mkdirSync(join(consumerDir, 'node_modules', '@sentropic'), { recursive: true });
  execFileSync('npm', ['pack', '--pack-destination', packDir, '--loglevel=error'], { cwd: PKG_DIR });
  const tgz = readdirSync(packDir).find((name) => name.endsWith('.tgz'));
  if (!tgz) throw new Error('npm pack did not produce a tarball');
  mkdirSync(pkgTarget, { recursive: true });
  execFileSync('tar', ['-xzf', join(packDir, tgz), '-C', pkgTarget, '--strip-components=1']);
  writeFileSync(join(consumerDir, 'package.json'), JSON.stringify({ name: 'packed-consumer', type: 'module', private: true }));
  return { root, consumerDir };
}

describe('chat-core packed tarball exports', () => {
  it('resolves ./live-document-port, ./assistant-rounds, and root re-exports from packed tarball', () => {
    const { root, consumerDir } = packAndExtract();
    try {
      const script = [
        "import assert from 'node:assert/strict';",
        "const livePort = await import('@sentropic/chat-core/live-document-port');",
        "const rounds = await import('@sentropic/chat-core/assistant-rounds');",
        "const core = await import('@sentropic/chat-core');",
        'assert.ok(livePort);',
        "assert.equal(typeof rounds.runAssistantRounds, 'function');",
        "assert.equal(core.runAssistantRounds, rounds.runAssistantRounds);",
        "const state = { iteration: 0, maxIterations: 2, continueGenerationLoop: true, toolCalls: [], contentParts: [], reasoningParts: [] };",
        "const outcome = await rounds.runAssistantRounds(state, async () => 'stop');",
        "assert.equal(outcome, 'stop');",
      ].join('\n');
      execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: consumerDir });
      expect(true).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
