import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { publishTree, verifyTree } from '../src/workspace-store/local-tree.js';

it('should stage an npm install, verify the winner, and reject corrupted content', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'workspace-store-'));
  const identity = { scope: { tenant: 't', repo: 'r' }, storeKey: 'key', treeGeneration: 'generation' };
  const build = vi.fn(async (directory: string, args: readonly string[]) => {
    expect(args).toEqual(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--offline', '--workspaces']);
    expect(readdirSync(parent)).toEqual([expect.stringMatching(/^\.stage-generation-/)]);
    writeFileSync(join(directory, 'package.js'), 'installed');
    return { tarballs: [], installScripts: [], workspaceClosure: [] };
  });
  const tree = await publishTree(parent, identity, { workspaces: 'all', includeWorkspaceRoot: false }, build, true);
  await expect(publishTree(parent, identity, { workspaces: 'all', includeWorkspaceRoot: false }, build)).resolves.toBe(tree);
  expect(build).toHaveBeenCalledTimes(1);
  expect(statSync(tree).mode & 0o777).toBe(0o555);
  const installed = join(tree, 'node_modules/package.js');
  expect(statSync(installed).mode & 0o777).toBe(0o444);
  expect(readFileSync(installed, 'utf8')).toBe('installed');
  expect(verifyTree(tree, identity).files).toHaveLength(2);
  expect(() => verifyTree(tree, { ...identity, storeKey: 'other' })).toThrow(/receipt/);
  chmodSync(installed, 0o644);
  writeFileSync(installed, 'modified');
  chmodSync(installed, 0o444);
  expect(() => verifyTree(tree, identity)).toThrow(/contents/);
});
