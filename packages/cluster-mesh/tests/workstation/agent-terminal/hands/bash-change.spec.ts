// SPDX-License-Identifier: Apache-2.0
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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
  async utimes() {}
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
  expect(confirm.mock.calls[0]![0]).toMatchObject({ target: expect.stringContaining('replace "d/c"'), diff: expect.stringContaining('-one\n+two'), detail: '3 changes, 6 lines' });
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
    + '- replace "b": b changed since it was shown: read it again\nNot applied:\n- replace "c"\nprinted');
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

it('writes nothing when the folder changed before the approval, or the owner refuses or stops', async () => {
  const { base, root, go, text, confirm } = setup({ a: '1\n', 'd/b': '1\n' });
  const both: Script = async (fs) => { await sed(fs, 'a', '1', '2'); await sed(fs, 'd/b', '1', '2'); };
  confirm.mockImplementationOnce(async () => { writeFileSync(join(root, 'd/b'), '3\n'); return true; });
  expect(await go(both)).toMatchObject({ status: 'error', text: expect.stringMatching(/^No files changed by this call\.[\s\S]*"d\/b" changed since/) });
  writeFileSync(join(root, 'd/b'), '1\n');
  confirm.mockImplementationOnce(async () => {
    renameSync(join(root, 'd'), join(base, 'd'));
    symlinkSync(join(base, 'd'), join(root, 'd'));
    return true;
  });
  expect(await go(both)).toMatchObject({ status: 'error' });
  expect(readFileSync(join(base, 'd/b'), 'utf8')).toBe('1\n');
  const one: Script = (fs) => sed(fs, 'a', '1', '2');
  confirm.mockResolvedValueOnce(false);
  expect((await go(one)).text).toContain('The owner refused');
  const stop = new AbortController();
  confirm.mockImplementationOnce(async () => { stop.abort(); return true; });
  expect(await go(one, stop.signal)).toMatchObject({ status: 'interrupted', text: expect.stringContaining('No files changed') });
  expect(text('a')).toBe('1\n');
});

it('stops the clock during the question, then gives the writes their own 30 seconds', async () => {
  let held = false;
  const { go, text, confirm } = setup({ a: '1\n' }, (work, signal) => (held
    ? new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }) : Promise.resolve(work())));
  const one: Script = (fs) => sed(fs, 'a', '\n', '!\n');
  vi.useFakeTimers();
  confirm.mockImplementation(() => new Promise((answer) => { setTimeout(() => answer(true), 90_000); }));
  const slow = go(one);
  await vi.advanceTimersByTimeAsync(90_100);
  expect(await slow).toMatchObject({ status: 'ok' });
  held = true;
  const settled = vi.fn(), late = go(one).finally(settled);
  await vi.advanceTimersByTimeAsync(119_000);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_100);
  expect(await late).toMatchObject({ status: 'error', exitCode: 124, text: expect.stringContaining('time limit') });
  confirm.mockImplementationOnce(() => new Promise(() => {}));
  const stop = new AbortController(), stopped = go(one, stop.signal);
  await vi.advanceTimersByTimeAsync(60_000);
  stop.abort();
  expect(await stopped).toMatchObject({ status: 'interrupted' });
  expect(text('a')).toBe('1!\n');
});

it('discards a script that fails, names its changes, and never saves from the scratch variant', async () => {
  const { root, go, hand, confirm } = setup({ a: '1\n' });
  const act = (code: number): Script => async (fs) => { await sed(fs, 'a', '1', '2'); await fs.writeFile(`${W}note`, 'x'); return code; };
  expect(await go(act(3))).toMatchObject({ status: 'error', exitCode: 3,
    text: 'No files changed by this call.\nDiscarded changes:\n- "a"\n- "note"\nBash exited with code 3.\nprinted' });
  expect(hand.scratch!.description).toContain('Writes disappear');
  expect(hand.scratch!.description).toMatch(/no files are kept.*create or edit/i);
  expect(await go(async (fs) => { await fs.readFile(`${W}a`); }, never(), hand.scratch)).toMatchObject({ status: 'ok', text: 'printed' });
  expect(await go(act(0), never(), hand.scratch)).toMatchObject({
    status: 'ok', exitCode: 0,
    text: expect.stringMatching(/^No files changed by this call\.[\s\S]*not kept on disk[\s\S]*Discarded changes:\n- "a"\n- "note"\nprinted$/),
  });
  const created = await go(async (fs) => { await fs.mkdir(`${W}notes`, { recursive: true }); await fs.writeFile(`${W}notes/essai.txt`, 'bonjour\n'); }, never(), hand.scratch);
  expect(created).toMatchObject({ status: 'ok', exitCode: 0, text: expect.stringContaining('- "notes"\n- "notes/essai.txt"') });
  expect(confirm).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual(['a']);
});

it('removes a tree that was read, one change per file', async () => {
  const { root, go } = setup({ 'd/a': '1\n', 'd/e/b': '1\n' });
  const end = await go(async (fs) => { await fs.readFile(`${W}d/a`); await fs.readFile(`${W}d/e/b`); await fs.rm(`${W}d`, { recursive: true }); });
  expect(end.text).toContain('- delete "d/a"\n- delete "d/e/b"\n- remove folder "d/e"\n- remove folder "d"');
  expect(readdirSync(root)).toEqual([]);
});

it('removes the old content of a folder that the script makes again, then writes the new one', async () => {
  const { root, go, text } = setup({ 'build/old': '1\n', 'build/out': '1\n', 'build/keep': 'k\n', 'build/.env': 'A=1' });
  const again: Script = async (fs) => {
    for (const name of ['old', 'out', 'keep']) await fs.readFile(`${W}build/${name}`);
    await fs.mv(`${W}build/keep`, `${W}kept`);
    await fs.rm(`${W}build`, { recursive: true });
    await fs.mkdir(`${W}build`);
    await fs.writeFile(`${W}build/out`, 'x');
  };
  expect(await go(again)).toMatchObject({ status: 'error', text: expect.stringContaining('"build" holds an entry that bash cannot remove') });
  expect(readdirSync(root)).toEqual(['build']);
  unlinkSync(join(root, 'build/.env'));
  expect((await go(again)).text).toBe('Files changed by this call:\n- move "build/keep" -> "kept"\n- delete "build/old"\n- delete "build/out"\n'
    + '- remove folder "build"\n- new folder "build"\n- create "build/out"\nprinted');
  expect([readdirSync(join(root, 'build')), text('build/out'), text('kept')]).toEqual([['out'], 'x', 'k\n']);
});

it('names a copied program that loses its mode, and the size of a file over the limit', async () => {
  const { root, go } = setup({ prog: 'run\n', big: 'x'.repeat(8 * 1024 * 1024 + 1) });
  chmodSync(join(root, 'prog'), 0o755);
  expect((await go((fs) => fs.cp(`${W}prog`, `${W}new`))).text).toContain('- create "new" (executable mode not saved)\n');
  expect(statSync(join(root, 'new')).mode & 0o111).toBe(0);
  for (const act of [(fs) => fs.readFile(`${W}big`), async (fs) => { await fs.writeFile(`${W}good`, 'x'); await fs.rm(`${W}big`).catch(() => {}); }] as Script[]) {
    const { status, text } = await go(act);
    expect(status).toBe('error');
    expect(text).toContain('big is larger than 8 MiB (8388609 bytes)');
    expect(text).not.toContain('protected');
  }
});

const key = `AKIA${'A1B2C3D4E5F6G7H8'}`;
it.each<[string, Script, string]>([
  ['an unread file', (fs) => fs.writeFile(`${W}a`, 'x'), 'read "a" before'],
  ['an unread deletion', (fs) => fs.rm(`${W}a`), 'read "a" before'],
  ['a stale reading', (fs) => sed(fs, 'stale', '1', '2'), '"stale" changed since it was read'],
  ['a binary file', (fs) => fs.writeFile(`${W}n`, 'a\0'), 'binary'],
  ['a secret', (fs) => fs.writeFile(`${W}n`, `${key}\n`), 'known secret form'],
  ['a masked text', (fs) => fs.writeFile(`${W}n`, '[masked]'), 'known secret form'],
  ['a program', async (fs) => { await fs.writeFile(`${W}n`, 'x'); await fs.chmod(`${W}n`, 0o755); }, 'mode of "n"'],
  ['a time', (fs) => fs.utimes(`${W}a`, new Date(0), new Date(0)), 'times of "a"'],
  ['a folder with a secret file', async (fs) => { await fs.readFile(`${W}s/b`); await fs.rm(`${W}s`, { recursive: true }); }, 'cannot remove'],
  ['a handled refusal', async (fs) => { await fs.writeFile(`${W}n`, 'x'); await fs.writeFile(`${W}private/x`, 'x').catch(() => {}); }, 'protected'],
  ['a long diff', async (fs) => { await fs.writeFile(`${W}n`, 'x\n'.repeat(800)); await fs.writeFile(`${W}m`, 'x\n'.repeat(800)); }, 'more than 1500 lines'],
  ['a large file', (fs) => fs.writeFile(`${W}n`, 'x'.repeat(256 * 1024 + 1)), 'larger than 256 KiB'],
])('refuses %s with every other change of the call', async (_name, act, cause) => {
  const { root, go, confirm, ledger } = setup({ a: '1\n', stale: '1\n', 's/b': '1\n', 's/.env': 'A=1' });
  mkdirSync(join(root, 'private'));
  ledger.set('stale', sha256('0\n'));
  const end = await go(async (fs) => { await fs.writeFile(`${W}good`, 'x'); await act(fs); });
  expect(end).toMatchObject({ status: 'error', text: expect.stringContaining(cause) });
  expect(end.text).toMatch(/^No files changed by this call\./);
  expect(end.text).not.toContain(key);
  expect(confirm).not.toHaveBeenCalled();
  expect(readdirSync(root).sort()).toEqual(['a', 'private', 's', 'stale']);
});
