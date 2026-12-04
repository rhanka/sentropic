import { chmodSync, mkdtempSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { collectTree, type LocalTree } from '../src/workspace-store/local-gc.js';
import { publishTree } from '../src/workspace-store/local-tree.js';

it('should finish an interrupted tombstone after an earlier unlink', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'workspace-gc-')), budget = Number.MAX_SAFE_INTEGER;
  const tree: LocalTree = { treeGeneration: 'old', storeKey: 'old', scope: { tenant: 't', repo: 'r' } };
  const live = await publishTree(parent, tree, { workspaces: [], includeWorkspaceRoot: false },
    async () => ({ tarballs: [], installScripts: [], workspaceClosure: [] }));
  expect(() => collectTree(parent, tree, budget, false, () => { throw new Error('Interrupted'); })).toThrow('Interrupted');
  const trash = join(parent, '.trash-old');
  renameSync(live, trash);
  chmodSync(trash, 0o755);
  unlinkSync(join(trash, 'receipt.json'));
  expect(collectTree(parent, structuredClone(tree), budget, false, () => undefined)).toBeGreaterThan(0);
  expect(readdirSync(parent)).toEqual([]);
});
