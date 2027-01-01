// SPDX-License-Identifier: Apache-2.0
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createBashHand } from '../../../../src/workstation/agent-terminal/hands/bash.js';
import type { BashOptions, BashPackage, IFileSystem, OverlayFsOptions } from '../../../../src/workstation/agent-terminal/hands/bash-port.js';
import { sha256 } from '../../../../src/workstation/agent-terminal/hands/hand.js';
import { createHands } from '../../../../src/workstation/agent-terminal/hands/index.js';
import { folderLock, type Lock } from '../../../../src/workstation/agent-terminal/hands/lock.js';
import type { ReadLedger } from '../../../../src/workstation/agent-terminal/hands/reading.js';
import type { Confirm } from '../../../../src/workstation/agent-terminal/types.js';
import { DEFAULT_WORKSTATION_POLICY } from '../../../../src/workstation/lane-pilot/policy.js';
import { MEMORY, call, cleanScratch, never, scratch, yes } from './scratch.js';

afterEach(() => { vi.useRealTimers(); cleanScratch(); });
const W = '/workspace/';

/** A small overlay with the rules of the real one: it reads the disk, writes in memory and hides what was removed. */
class Overlay {
  entries = new Map<string, { data?: Buffer; mode: number }>();
  gone = new Set<string>();
  constructor(private options: OverlayFsOptions) {}
  async stat(path: string) {
    const entry = this.entries.get(path);
    if (!entry) for (let p = path; p !== '/'; p = posix.dirname(p)) if (this.gone.has(p)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    const host = entry ? undefined : lstatSync(join(this.options.root, path.slice(W.length)));
    const isDirectory = entry ? !entry.data : host!.isDirectory();
    return { isDirectory, isFile: !isDirectory, isSymbolicLink: false, mode: entry?.mode ?? host!.mode & 0o777, size: 0, mtime: new Date(0) };
  }
  lstat = (path: string) => this.stat(path);
  exists = (path: string) => this.stat(path).then(() => true, () => false);
  readFileBuffer = async (path: string) => this.entries.get(path)!.data!;
  async mkdir(path: string) {
    for (let p = path; p.length >= W.length; p = posix.dirname(p)) if (!await this.exists(p)) this.entries.set(p, { mode: 0o755 });
  }
  async writeFile(path: string, data: string | Uint8Array) {
    await this.mkdir(posix.dirname(path));
    this.entries.set(path, { data: Buffer.from(data as string), mode: this.entries.get(path)?.mode ?? 0o644 });
  }
  async rm(path: string) {
    for (const key of this.entries.keys()) if (key === path || key.startsWith(`${path}/`)) this.entries.delete(key);
    this.gone.add(path);
  }
  async chmod(path: string, mode: number) { this.entries.get(path)!.mode = mode; }
}

type Script = (fs: IFileSystem) => Promise<number | void>;
function setup(files: Record<string, string>, lock: Lock = async (work) => work()) {
  const { base, root } = scratch(files, MEMORY), ledger: ReadLedger = new Map();
  let script: Script;
  class Shell {
    constructor(private options: BashOptions) {}
    async exec() { return { stdout: 'printed', stderr: '', exitCode: await script(this.options.fs) ?? 0, env: {} }; }
  }
  const pkg = { Bash: Shell, OverlayFs: Overlay, decodeBytesToUtf8: (text: string) => text } as unknown as BashPackage;
  const hand = createBashHand({ root }, { policy: { ...DEFAULT_WORKSTATION_POLICY, dlpMasks: ['private'] } }, async () => pkg, { ledger, lock });
  const confirm = vi.fn<Confirm>(async () => true);
  const go = (act: Script, signal = never(), used = hand) => { script = act; return used.run({ command: 'script' }, yes, signal, confirm); };
  return { base, root, ledger, hand, confirm, go, text: (name: string) => readFileSync(join(root, name), 'utf8') };
}
const sed = async (fs: IFileSystem, name: string, from: string, to: string) =>
  fs.writeFile(W + name, (await fs.readFile(W + name)).replace(from, to));

it('saves sed -i on three files after one question and keeps the modes', async () => {
  const { root, go, text, confirm, ledger } = setup({ a: 'one\n', b: 'one\n', 'd/c': 'one\n' });
  chmodSync(join(root, 'a'), 0o755);
  ledger.set('a', sha256('one\n'));
  const end = await go(async (fs) => { for (const name of ['a', 'b', 'd/c']) await sed(fs, name, 'one', 'two'); });
  expect(end).toMatchObject({ status: 'ok', exitCode: 0, text: 'Files changed by this call:\n- replace "a"\n- replace "b"\n- replace "d/c"\nprinted' });
  expect([text('a'), text('b'), text('d/c')]).toEqual(['two\n', 'two\n', 'two\n']);
  expect(statSync(join(root, 'a')).mode & 0o777).toBe(0o755);
  expect(ledger.has('a')).toBe(false);
  expect(confirm).toHaveBeenCalledOnce();
  expect(confirm.mock.calls[0]![0]).toMatchObject({ target: expect.stringContaining('replace "d/c"'), diff: expect.stringContaining('-one\n+two'), detail: expect.stringContaining('s left') });
  expect(readdirSync(root).sort()).toEqual(['a', 'b', 'd']);
});

it('creates a folder with two files, and asks nothing for a script that only reads', async () => {
  const { go, text, confirm } = setup({ a: 'one\n' });
  expect(await go(async (fs) => { await fs.readFile(`${W}a`); await fs.writeFile(`${W}tmp`, 'x'); await fs.rm(`${W}tmp`); })).toMatchObject({ status: 'ok', text: 'printed' });
  expect(confirm).not.toHaveBeenCalled();
  const end = await go(async (fs) => { await fs.mkdir(`${W}n/m`, { recursive: true }); await fs.writeFile(`${W}n/m/x`, 'x\n'); await fs.writeFile(`${W}n/m/y`, 'y\n'); });
  expect(end).toMatchObject({ status: 'ok', text: expect.stringContaining('- new folder "n"\n- new folder "n/m"\n- create "n/m/x"\n- create "n/m/y"') });
  expect([text('n/m/x'), text('n/m/y')]).toEqual(['x\n', 'y\n']);
});

it('moves a program to another folder, then a folder with its content', async () => {
  const { root, go, text } = setup({ 'a.sh': 'run\n', 'old/b': 'b\n' });
  chmodSync(join(root, 'a.sh'), 0o755);
  const { ino } = statSync(join(root, 'a.sh'));
  const end = await go(async (fs) => { await fs.mkdir(`${W}bin`); await fs.mv(`${W}a.sh`, `${W}bin/b.sh`); });
  expect(end).toMatchObject({ status: 'ok', text: expect.stringContaining('- move "a.sh" -> "bin/b.sh"') });
  expect(statSync(join(root, 'bin/b.sh'))).toMatchObject({ ino, mode: 0o100755 });
  expect(await go((fs) => fs.mv(`${W}old`, `${W}new`))).toMatchObject({ status: 'ok' });
  expect(text('new/b')).toBe('b\n');
  expect(existsSync(join(root, 'old'))).toBe(false);
});

it('refuses 33 changes in full and says how many, a new folder included', async () => {
  const { root, go, confirm } = setup({});
  const files = (count: number, folder = ''): Script => async (fs) => { for (let i = 0; i < count; i++) await fs.writeFile(`${W}${folder}f${i}`, 'x'); };
  for (const act of [files(33), files(32, 'n/')]) {
    expect(await go(act)).toMatchObject({ status: 'error', text: expect.stringMatching(/^No files changed by this call\.[\s\S]*makes 33 changes/) });
  }
  expect(confirm).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual([]);
  expect(await go(files(32))).toMatchObject({ status: 'ok' });
  expect(readdirSync(root)).toHaveLength(32);
});

it('stops when the second of three writes fails and lists exactly what happened', async () => {
  let other = () => {};
  const stop = new AbortController();
  const { root, go, text } = setup({ a: '1\n', b: '1\n', c: '1\n' }, async (work) => {
    const pending = work();
    setImmediate(() => other()); // after the first write, before the second
    return pending;
  });
  other = () => writeFileSync(join(root, 'b'), 'other session\n');
  const end = await go(async (fs) => { for (const name of ['a', 'b', 'c']) await sed(fs, name, '1', '2'); });
  expect(end).toMatchObject({ status: 'error', exitCode: 1 });
  expect(end.text).toBe('Only a part of the changes was made. Nothing was rolled back.\nApplied:\n- replace "a"\nFailed:\n'
    + '- replace "b": "b" changed since bash used it: read it again\nNot applied:\n- replace "c"\nprinted');
  expect([text('a'), text('b'), text('c')]).toEqual(['2\n', 'other session\n', '1\n']);
  other = () => stop.abort();
  const stopped = await go(async (fs) => { for (const name of ['a', 'b']) await sed(fs, name, '\n', '!\n'); }, stop.signal);
  expect(stopped).toMatchObject({ status: 'error', text: expect.stringContaining('Applied:\n- replace "a"\nFailed:\n- replace "b": the owner stopped the call') });
});

it('waits while another stp changes files in the same folder', async () => {
  const { root, home } = scratch({}, MEMORY), env = { HOME: home };
  const { hands } = createHands({ folder: root, canAct: true, closedSpace: { home, env, policy: DEFAULT_WORKSTATION_POLICY } });
  let release!: () => void;
  const other = folderLock(root, env)(() => new Promise<void>((done) => { release = done; }), never());
  const pending = call(hands.find(({ name }) => name === 'create')!, { path: 'n', content: 'x' });
  await new Promise((next) => { setTimeout(next, 120); });
  expect(existsSync(join(root, 'n'))).toBe(false);
  release();
  await other;
  expect(await pending).toMatchObject({ status: 'ok' });
});
