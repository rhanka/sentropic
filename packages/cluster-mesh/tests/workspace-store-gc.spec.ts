import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { collectTree, type LocalTree } from '../src/workspace-store/local-gc.js';
import { publishTree } from '../src/workspace-store/local-tree.js';

vi.mock(import('node:fs'), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, unlinkSync: vi.fn(fs.unlinkSync) };
});

async function abandonedStage() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-gc-')), parent = join(root, 'trees');
  mkdirSync(parent);
  const name = '.stage-old-exact', path = join(parent, name);
  mkdirSync(path);
  writeFileSync(join(path, 'partial'), Buffer.alloc(8192, 1));
  const { dev, ino } = lstatSync(path, { bigint: true });
  const tree = { treeGeneration: 'old', storeKey: 'old', scope: { tenant: 't', repo: 'r' },
    stage: { name, id: `${dev}:${ino}` } };
  await publishTree(parent, tree, { workspaces: [], includeWorkspaceRoot: false },
    async () => ({ tarballs: [], installScripts: [], workspaceClosure: [] }));
  return { root, parent, path, tree };
}

it('should preserve staging when the whole generation exceeds the budget', async () => {
  const { parent, path, tree } = await abandonedStage();
  const bytes = collectTree(parent, tree, Number.MAX_SAFE_INTEGER, true, () => undefined)!;
  expect(collectTree(parent, tree, bytes - 1, false, () => undefined)).toBeNull();
  expect(existsSync(path)).toBe(true);
});

it('should replay the persisted tombstones after GC interrupts its first unlink', async () => {
  const { root, parent, tree } = await abandonedStage();
  const journal = join(root, 'journal.json'), foreign = '.stage-old-untracked';
  mkdirSync(join(parent, foreign));
  const unlink = vi.mocked(unlinkSync), remove = unlink.getMockImplementation()!;
  unlink.mockImplementationOnce(path => { remove(path); throw new Error('Interrupted after unlink'); });
  try {
    expect(() => collectTree(parent, tree, Number.MAX_SAFE_INTEGER, false,
      () => writeFileSync(journal, JSON.stringify(tree)))).toThrow('Interrupted after unlink');
  } finally { unlink.mockReset(); }
  expect(existsSync(journal)).toBe(true);
  expect(readdirSync(parent).sort()).toEqual(['.stage-old-untracked', '.trash-old', '.trash-stage-old']);
  const saved: LocalTree = JSON.parse(readFileSync(journal, 'utf8'));
  expect(collectTree(parent, saved, Number.MAX_SAFE_INTEGER, false, () => undefined)).toBeGreaterThan(0);
  expect(readdirSync(parent)).toEqual([foreign]);
});
