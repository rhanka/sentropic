import { chmodSync, fsyncSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { publishTree, verifyTree } from '../src/workspace-store/local-tree.js';

vi.mock(import('node:fs'), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), readFileSync: vi.fn(fs.readFileSync) };
});

it.each(['stage', 'sibling'])('should reject a same-device mount in a %s before sealing or reuse', async kind => {
  const parent = mkdtempSync(join(tmpdir(), 'workspace-mount-'));
  const sibling = { scope: { tenant: 't', repo: 'r' }, storeKey: 'key', treeGeneration: 'sibling' };
  const selection = { workspaces: [], includeWorkspaceRoot: false };
  let mounted = '';
  const build = async (path: string) => {
    const file = join(path, 'package.js');
    writeFileSync(file, 'installed');
    if (kind === 'stage') mounted = file;
    return { tarballs: [], installScripts: [], workspaceClosure: [] };
  };
  if (kind === 'sibling') {
    const path = await publishTree(parent, sibling, selection, build);
    mounted = join(path, 'node_modules/package.js');
  }
  const read = vi.mocked(readFileSync), actual = read.getMockImplementation()!;
  read.mockImplementation((path, options) => path === '/proc/self/mountinfo'
    ? actual(path, options) + `200 100 8:1 /external ${mounted} rw - ext4 /dev/test rw\n`
    : actual(path, options));
  try {
    const next = { ...sibling, treeGeneration: 'next' };
    await expect(publishTree(parent, next, selection, build, false, [sibling])).rejects.toThrow(/mounted/i);
    expect(statSync(mounted).mode & 0o777).toBe(kind === 'stage' ? 0o644 : 0o444);
  } finally { read.mockReset(); }
});

it('should sync the trees directory when adopting a winner after an interrupted rename', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'workspace-replay-'));
  const identity = { scope: { tenant: 't', repo: 'r' }, storeKey: 'key', treeGeneration: 'generation' };
  const selection = { workspaces: [], includeWorkspaceRoot: false };
  const build = vi.fn(async () => ({ tarballs: [], installScripts: [], workspaceClosure: [] }));
  const sync = vi.mocked(fsyncSync);
  const synced: string[] = [];
  const realSync = sync.getMockImplementation()!;
  let interrupt = true;
  sync.mockImplementation(fd => {
    const path = readlinkSync(`/proc/self/fd/${fd}`);
    if (interrupt && path === parent) throw new Error('Interrupted before directory fsync');
    realSync(fd);
    synced.push(path);
  });
  try {
    await expect(publishTree(parent, identity, selection, build)).rejects.toThrow('Interrupted before directory fsync');
    interrupt = false;
    await expect(publishTree(parent, identity, selection, build)).resolves.toBe(join(parent, 'generation'));
    expect(synced).toContain(parent);
    expect(build).toHaveBeenCalledTimes(1);
  } finally { sync.mockReset(); }
});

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
