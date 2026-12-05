import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { planWorkspaceStoreViewV1 as plan, verifyWorkspaceStoreRebuildsV1 as verify } from '../src/workspace-store/index.js';
import { directoryIdentity, publishTree } from '../src/workspace-store/local-tree.js';
import { attachWorkspaceStoreViewV1 as attach, materializeWorkspaceStoreViewV1 as materialize } from '../src/workspace-store/local-view.js';
import type { WorkspaceStoreReceiptV1 } from '../src/workspace-store/receipt.js';

vi.mock(import('node:fs'), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), renameSync: vi.fn(fs.renameSync), rmdirSync: vi.fn(fs.rmdirSync), writeFileSync: vi.fn(fs.writeFileSync) };
});

vi.mock(import('../src/workspace-store/local-tree.js'), async importOriginal => {
  const tree = await importOriginal();
  return { ...tree, directoryIdentity: vi.fn(tree.directoryIdentity) };
});

it.each(['a lost marker', 'an unowned backup'])('should refuse private conversion with %s', async (scenario) => {
  const { lane, mount, identity } = await attachedView();
  unlinkSync(join(lane, 'node_modules/.workspace-store-view'));
  const backup = join(lane, '.workspace-store-previous');
  if (scenario === 'an unowned backup') mkdirSync(backup);
  let refused = false;
  try { materialize(lane, mount, identity); } catch { refused = true; }
  expect(existsSync(backup)).toBe(scenario === 'an unowned backup');
  expect(refused).toBe(true);
  expect(lstatSync(join(lane, 'node_modules/dep')).isSymbolicLink()).toBe(true);
});

it('should replay the journal after moving the attached view aside', async () => {
  const { lane, mount, identity } = await attachedView();
  const rename = vi.mocked(renameSync), target = join(lane, 'node_modules');
  const realRename = rename.getMockImplementation()!;
  rename.mockImplementation((from, to) => {
    if (to === target && String(from).startsWith(join(lane, '.workspace-store-stage-'))) {
      throw new Error('Interrupted before the private rename');
    }
    realRename(from, to);
  });
  try {
    expect(() => materialize(lane, mount, identity)).toThrow('Interrupted before the private rename');
  } finally { rename.mockReset(); }
  expect(existsSync(target)).toBe(false);
  materialize(lane, mount, identity);
  materialize(lane, mount, identity);
  expect(lstatSync(join(target, 'dep')).isFile()).toBe(true);
  expect(readFileSync(join(target, 'dep'), 'utf8')).toBe('payload');
});

it('should preserve a later backup with the completed switch’s former inode', async () => {
  const { lane, mount, identity } = await attachedView();
  const backup = join(lane, '.workspace-store-previous');
  const original = directoryIdentity(join(lane, 'node_modules'));
  materialize(lane, mount, identity);
  expect(existsSync(backup)).toBe(false);
  mkdirSync(backup);
  writeFileSync(join(backup, 'unrelated'), 'keep');
  const identify = vi.mocked(directoryIdentity), realIdentity = identify.getMockImplementation()!;
  // Inode reuse timing varies by filesystem. Replay sees the former inode for the new backup.
  identify.mockImplementation(path => path === backup ? original : realIdentity(path));
  try { materialize(lane, mount, identity); } finally { identify.mockReset(); }
  expect(existsSync(join(backup, 'unrelated'))).toBe(true);
});

it('should materialize a fresh attachment after a completed switch', async () => {
  const { lane, mount, identity } = await attachedView();
  materialize(lane, mount, identity);
  rmSync(join(lane, 'node_modules'), { recursive: true });
  attach(lane, mount, identity, []);
  expect(() => materialize(lane, mount, identity)).not.toThrow();
  expect(lstatSync(join(lane, 'node_modules/dep')).isFile()).toBe(true);
});

async function interruptedRetirement() {
  const view = await attachedView();
  const { lane, mount, identity } = view;
  const remove = vi.mocked(rmdirSync);
  remove.mockImplementationOnce(() => { throw new Error('Interrupted before removing the retired view'); });
  try {
    expect(() => materialize(lane, mount, identity)).toThrow('Interrupted before removing the retired view');
  } finally { remove.mockReset(); }
  const journal = join(lane, '.workspace-store-switch');
  const saved = JSON.parse(readFileSync(journal, 'utf8'));
  expect(saved.completed).toBe(true);
  const retired = join(lane, readdirSync(lane).find(name => name.endsWith('.previous'))!);
  expect(readdirSync(retired)).toEqual([]);
  return { ...view, retired, journal, saved };
}

it.each(['replay', 'fresh attachment'])('should collect an interrupted retired view on %s', async (operation) => {
  const { lane, mount, identity, retired } = await interruptedRetirement();
  const unrelated = join(lane, '.workspace-store-stage-unrelated.previous');
  mkdirSync(unrelated);
  if (operation === 'replay') materialize(lane, mount, identity);
  else {
    rmSync(join(lane, 'node_modules'), { recursive: true });
    attach(lane, mount, identity, []);
  }
  expect(existsSync(retired)).toBe(false);
  expect(existsSync(unrelated)).toBe(true);
});

it('should preserve an empty replacement at the old retired path with matching recorded ctime', async () => {
  const { lane, mount, identity, retired, saved } = await interruptedRetirement();
  const original = lstatSync(retired, { bigint: true });
  materialize(lane, mount, identity);
  const replacement = join(lane, `${saved.stageName}.previous`);
  mkdirSync(replacement);
  const stat = vi.mocked(lstatSync), realStat = stat.getMockImplementation()!;
  stat.mockImplementation((...args) => {
    const result = realStat(...args);
    return args[0] === replacement && result
      ? Object.assign(result, { dev: original.dev, ino: original.ino, ctimeNs: original.ctimeNs }) : result;
  });
  try { materialize(lane, mount, identity); } finally { stat.mockReset(); }
  expect(existsSync(replacement)).toBe(true);
});

it.each(['replay', 'fresh attachment'])('should refuse a switch journal without a retired name on %s', async (operation) => {
  const { lane, mount, identity, retired, journal, saved } = await interruptedRetirement();
  delete saved.retiredName;
  writeFileSync(journal, JSON.stringify(saved));
  if (operation === 'fresh attachment') rmSync(join(lane, 'node_modules'), { recursive: true });
  expect(() => operation === 'replay' ? materialize(lane, mount, identity) : attach(lane, mount, identity, []))
    .toThrow('Invalid workspace store switch journal');
  expect(readdirSync(retired)).toEqual([]);
});

it.each(['non-empty', 'replacement'])('should preserve a %s retired directory on replay and attach', async (scenario) => {
  const { lane, mount, identity, retired } = await interruptedRetirement();
  if (scenario === 'non-empty') writeFileSync(join(retired, 'keep'), 'unrelated payload');
  else {
    renameSync(retired, `${retired}.displaced`);
    mkdirSync(retired);
  }
  materialize(lane, mount, identity);
  expect(existsSync(retired)).toBe(true);
  rmSync(join(lane, 'node_modules'), { recursive: true });
  attach(lane, mount, identity, []);
  expect(readdirSync(retired)).toEqual(scenario === 'non-empty' ? ['keep'] : []);
});

it('should keep an unrelated stage created at the old path after attach publishes', async () => {
  const { lane, mount, identity } = await attachedView();
  const target = join(lane, 'node_modules');
  rmSync(target, { recursive: true });
  const rename = vi.mocked(renameSync), realRename = rename.getMockImplementation()!;
  let unrelated = '';
  rename.mockImplementation((from, to) => {
    realRename(from, to);
    if (to === target) {
      mkdirSync(from);
      unrelated = join(String(from), 'keep');
      writeFileSync(unrelated, 'unrelated stage');
    }
  });
  try { attach(lane, mount, identity, []); } finally { rename.mockReset(); }
  expect(existsSync(unrelated)).toBe(true);
});

it('should keep a replacement stage when materialization fails before journaling', async () => {
  const { lane, mount, identity } = await attachedView();
  const write = vi.mocked(writeFileSync), realWrite = write.getMockImplementation()!;
  let unrelated = '';
  write.mockImplementation((file, data, options) => {
    const path = String(file);
    if (!path.endsWith('.json')) return realWrite(file, data, options);
    const stage = path.slice(0, -'.json'.length);
    renameSync(stage, `${stage}.displaced`);
    mkdirSync(stage);
    unrelated = join(stage, 'keep');
    realWrite(unrelated, 'unrelated stage');
    throw new Error('Interrupted before journaling the stage');
  });
  try {
    expect(() => materialize(lane, mount, identity)).toThrow('Interrupted before journaling the stage');
  } finally { write.mockReset(); }
  expect(existsSync(unrelated)).toBe(true);
});

async function attachedView() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-view-')), lane = join(root, 'lane');
  mkdirSync(lane);
  const identity = { scope: { tenant: 't', repo: 'r' }, storeKey: 'key', treeGeneration: 'generation' };
  const tree = await publishTree(root, identity, { workspaces: [], includeWorkspaceRoot: false }, async directory => {
    writeFileSync(join(directory, 'dep'), 'payload');
    return { tarballs: [], installScripts: [], workspaceClosure: [] };
  });
  const mount = { kind: 'local', path: join(tree, 'node_modules'), readOnly: true } as const;
  attach(lane, mount, identity, []);
  return { lane, mount, identity };
}

it('should resolve a workspace peer and its reverse dependents by installed path', () => {
  const result = plan({
    'node_modules/@test/peer': { link: true, resolved: 'packages/peer' },
    'packages/peer': { name: '@test/peer', version: '1' },
    'node_modules/consumer': { version: '2', peerDependencies: { '@test/peer': '*' } },
    'node_modules/parent': { version: '3', dependencies: { consumer: '*' } },
    'node_modules/tarball': { version: '1', resolved: 'file:tarball.tgz' },
    'node_modules/other': { version: '4', dependencies: { consumer: '*' } },
    'node_modules/other/node_modules/consumer': { version: '1' },
  });
  expect(result.workspaceLinks).toEqual({ '@test/peer': 'packages/peer' });
  expect(result.workspaceClosure).toEqual([
    { name: 'consumer', path: 'consumer', version: '2' },
    { name: 'parent', path: 'parent', version: '3' },
    { name: 'tarball', path: 'tarball', version: '1' },
  ]);
});

it('should name the required rebuild that the receipt skipped', () => {
  const script: WorkspaceStoreReceiptV1['installScripts'][number] = {
    name: 'native-addon', path: 'parent/node_modules/native-addon', version: '1',
    disposition: 'skipped', reason: 'fixture policy',
  };
  expect(() => verify([script], [script.path])).toThrow(/native-addon.*fixture policy/);
  expect(() => verify([{ ...script, disposition: 'rebuilt', recipeId: 'native-v1' }], [script.path])).not.toThrow();
});
