// SPDX-License-Identifier: Apache-2.0
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BashOptions, ExecOptions, IFileSystem, OverlayFsOptions } from '../../../../src/workstation/agent-terminal/hands/bash-port.js';
import { expect, it, vi } from 'vitest';
import { DEFAULT_WORKSTATION_POLICY } from '../../../../src/workstation/lane-pilot/policy.js';
import { createBashHand } from '../../../../src/workstation/agent-terminal/hands/bash.js';

const decodeBytesToUtf8 = (bytes: string) => Buffer.from(bytes, 'latin1').toString('utf8');
const allowed = { allow: true as const, space: 'closed' as const, network: false, gitWrite: false };
const options = { policy: { ...DEFAULT_WORKSTATION_POLICY, dlpMasks: ['private'] } };

it('runs default shell calls on one guarded overlay without host writes or a network capability', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stp-bash-'));
  const host = join(root, 'visible.txt');
  const files = new Map<string, Uint8Array>();
  const directories = new Set<string>(), removed = new Set<string>();
  const readFileBuffer = vi.fn(async (path: string) => {
    const bytes = files.get(path);
    if (!bytes) throw new Error('Overlay was asked to read a host file');
    return bytes;
  });
  const hostPath = (path: string) => join(root, path.slice('/workspace/'.length));
  const stat: IFileSystem['stat'] = async (path) => {
    if (removed.has(path)) throw Object.assign(new Error('removed'), { code: 'ENOENT' });
    const directory = directories.has(path) || path === '/';
    const info = directory || files.has(path) ? undefined : await lstat(hostPath(path));
    return { isDirectory: info?.isDirectory() ?? directory, isFile: info?.isFile() ?? !directory,
      isSymbolicLink: info?.isSymbolicLink() ?? false, mode: 0o644, size: 1, mtime: new Date(0) };
  };
  const names = ['visible.txt', '.env', '.git', 'private', 'outside', 'hardlink', 'inside-link', 'masked-alias'];
  const fs: Partial<IFileSystem> = {
    readFile: async (path) => Buffer.from(await readFileBuffer(path)).toString(),
    readFileBuffer,
    writeFile: vi.fn(async (path, content) => { files.set(path, Buffer.from(content)); }),
    stat, lstat: stat,
    exists: (path) => stat(path).then(() => true, () => false),
    mkdir: async (path) => { removed.delete(path); directories.add(path); },
    rm: async (path) => { removed.add(path); files.delete(path); },
    chmod: vi.fn(async () => {}),
    utimes: vi.fn(async () => {}),
    realpath: async (path) => path,
    getAllPaths: () => { throw new Error('Overlay enumeration must be bounded by stp'); },
  };
  let mounted = 0;
  class FakeVolume {
    constructor(config: OverlayFsOptions) {
      mounted++;
      expect(config).toMatchObject({ root, mountPoint: '/workspace', allowSymlinks: false });
      Object.assign(this, fs);
    }
  }
  class FakeBash {
    constructor(private config: BashOptions) {}
    async exec(script: string, execution?: ExecOptions) {
      expect(this.config.fetch).toBeUndefined();
      expect(this.config.network).toBeUndefined();
      expect(this.config.customCommands).toBeUndefined();
      expect(this.config.cwd).toBe('/workspace');
      expect(execution?.timeoutMs).toBe(30_000);
      expect(execution?.signal?.aborted).toBe(false);
      const volume = this.config.fs!;
      if (script === 'rm visible.txt && mkdir visible.txt && ls visible.txt') {
        await volume.rm('/workspace/visible.txt');
        await volume.mkdir('/workspace/visible.txt');
        await volume.writeFile('/workspace/visible.txt/new', 'overlay only');
        return { stdout: (await volume.readdir('/workspace/visible.txt')).join('\n'), stderr: '', exitCode: 0, env: {} };
      }
      if (script === 'cat visible.txt | grep original > /workspace/copy') {
        expect(await volume.readdir('/workspace')).toEqual(['src', 'visible.txt']);
        expect(volume.getAllPaths()).toEqual(['/', '/workspace']);
        for (const name of names.slice(1)) {
          const path = `/workspace/${name}`;
          expect(volume.resolvePath('/workspace', name)).toBe(path);
          expect(await volume.exists(path)).toBe(false);
          await expect(volume.readFile(path)).rejects.toMatchObject({ code: 'EACCES' });
          await expect(volume.lstat(path)).rejects.toMatchObject({ code: 'EACCES' });
          await expect(volume.rm(path)).rejects.toMatchObject({ code: 'EACCES' });
          await expect(volume.realpath(path)).rejects.toMatchObject({ code: 'EACCES' });
          await expect(volume.readFileBuffer(path)).rejects.toThrow();
          await expect(volume.stat(path)).rejects.toThrow();
          await expect(volume.writeFile(path, 'forbidden')).rejects.toThrow();
          await expect(volume.cp(path, '/workspace/leak')).rejects.toThrow();
          await expect(volume.mv('/workspace/visible.txt', path)).rejects.toThrow();
        }
        await expect(volume.readFile('/etc/passwd')).rejects.toThrow();
        await expect(volume.readFile('/workspace/../etc/passwd')).rejects.toThrow();
        await expect(volume.symlink('/etc/passwd', '/workspace/new-link')).rejects.toThrow();
        await expect(volume.link('/workspace/visible.txt', '/workspace/new-link')).rejects.toThrow();
        await expect(volume.readlink('/workspace/outside')).rejects.toMatchObject({ code: 'EACCES' });
        await expect(volume.readFileBytes!('/workspace/visible.txt')).resolves.toBe('original');
        await volume.cp('/workspace/src', '/workspace/tree', { recursive: true });
        await expect(volume.readdirWithFileTypes!('/workspace/tree')).resolves.toMatchObject([{ name: 'note', isFile: true }]);
        await volume.mv('/workspace/tree', '/workspace/moved');
        expect(await volume.exists('/workspace/tree')).toBe(false);
        await expect(volume.readFile('/workspace/moved/note')).resolves.toBe('safe');
        await volume.appendFile('/workspace/src/note', '+memory');
        await volume.chmod('/workspace/src/note', 0o600);
        await volume.utimes('/workspace/src/note', new Date(0), new Date(0));
        await expect(volume.readFile('/workspace/src/note')).resolves.toBe('safe+memory');
        await volume.cp('/workspace/visible.txt', '/workspace/copy');
        expect(readFileBuffer.mock.calls.map(([path]) => path)).not.toContain('/workspace/visible.txt');
        await volume.writeFile('/workspace/visible.txt', 'memory');
      }
      const stdout = await volume.readFile('/workspace/copy');
      return { stdout, stderr: '', exitCode: 0, env: {} };
    }
  }
  try {
    await writeFile(host, 'original');
    await writeFile(join(root, '.env'), 'synthetic secret');
    await mkdir(join(root, '.git'));
    await mkdir(join(root, 'private'));
    await symlink('/outside', join(root, 'outside'));
    await link(join(root, '.env'), join(root, 'hardlink'));
    await symlink(host, join(root, 'inside-link'));
    await mkdir(join(root, 'masked-alias'));
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'note'), 'safe');
    await writeFile(join(root, 'src', '.env'), 'hidden');
    const alias = `${root}-alias`;
    await symlink(root, alias);
    const dlpMasks = ['private', '.', join(root, '..'), join(alias, 'masked-alias')];
    const hand = createBashHand({ root }, { policy: { ...options.policy, dlpMasks } },
      async () => ({ Bash: FakeBash, decodeBytesToUtf8, OverlayFs: FakeVolume as unknown as new (opts: OverlayFsOptions) => IFileSystem }));
    expect(hand.name).toBe('bash');
    const command = 'cat visible.txt | grep original > /workspace/copy';
    expect(await hand.preview({ command })).toMatchObject({ asks: 'nothing', network: false });
    const signal = new AbortController().signal;
    expect(await hand.run({ command }, allowed, signal))
      .toMatchObject({ status: 'ok', text: expect.stringMatching(/^Offline bash writes nothing to disk[\s\S]*Discarded changes:[\s\S]*- "copy"[\s\S]*\noriginal$/) });
    expect(await hand.run({ command: 'rm visible.txt && mkdir visible.txt && ls visible.txt' }, allowed, signal))
      .toMatchObject({ status: 'ok', text: expect.stringMatching(/^Offline bash writes nothing to disk[\s\S]*Discarded changes:[\s\S]*- "visible\.txt\/new"[\s\S]*\nnew$/) });
    expect(await readFile(join(root, 'src', 'note'), 'utf8')).toBe('safe');
    expect(mounted).toBe(2);
    expect(await readFile(host, 'utf8')).toBe('original');
    await expect(readFile(join(root, 'copy'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(`${root}-alias`, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

it('masks keys beside carriage returns or color escapes on either stream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stp-bash-output-'));
  const key = 'AKIA1234567890ABCDEF';
  const tail = 'ABCDEFGHIJKLMNOP';
  const samples = [
    [`x\r${key}\n`, key],
    [`${key}\rx\n`, key],
    [`x\x1b[31m${key}\x1b[0m\n`, key],
    [`x\r${key}\n ghp_12345678901234567890\x1b[31m${tail}\x1b[0m\n`, tail],
  ];
  try {
    for (const stream of ['stdout', 'stderr'] as const) {
      for (const [sample, protectedPart] of samples) {
        class Shell {
          async exec() { return { stdout: '', stderr: '', [stream]: sample, exitCode: 0, env: {} }; }
        }
        const hand = createBashHand({ root }, options, async () => ({
          Bash: Shell, decodeBytesToUtf8, OverlayFs: class {} as unknown as new () => IFileSystem,
        }));
        const result = await hand.run({ command: 'printf' }, allowed, new AbortController().signal);
        expect(result.status).toBe('ok');
        expect(result.text).toContain('x');
        expect(result.text).not.toContain(protectedPart);
        expect(result.text).not.toContain(key);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('bounds model output, masks secrets, and stops the shell when stp cancels', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stp-bash-limits-'));
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  let mounted = 0;
  class FakeVolume { constructor() { mounted++; } }
  class FakeBash {
    async exec(script: string, exec?: ExecOptions) {
      if (script === 'deadline') return { exitCode: 124, stdout: '', stderr: 'bash: execution aborted\n', env: {} };
      if (script === 'masked') return { exitCode: 7, stdout: 'x', stderr: '\u001b[31mAKIA\u001b[0m1234\r567890ABCDEF', env: {} };
      if (script === 'wait') {
        entered();
        await new Promise<void>((resolve) => exec!.signal!.addEventListener('abort', () => resolve(), { once: true }));
      }
      return { exitCode: 0, stdout: 'Authorization: Bearer synthetic_credential\n' + '🙂'.repeat(40_000), stderr: '', env: {} };
    }
  }
  try {
    const hand = createBashHand({ root }, options,
      async () => ({ Bash: FakeBash, decodeBytesToUtf8, OverlayFs: FakeVolume as unknown as new () => IFileSystem }));
    const stop = new AbortController();
    const large = await hand.run({ command: 'print' }, allowed, stop.signal);
    expect(large.truncated).toBe(true);
    expect(large.text).not.toContain('synthetic_credential');
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(65_536);
    const masked = await hand.run({ command: 'masked' }, allowed, stop.signal);
    expect(masked).toMatchObject({ status: 'error', text: expect.stringContaining('Bash exited with code 7.\nx\n') });
    expect(masked.text).not.toContain('1234567890ABCDEF');
    expect(await hand.run({ command: 'deadline' }, allowed, stop.signal)).toMatchObject({ status: 'error', text: 'The bash time limit expired.' });
    const running = hand.run({ command: 'wait' }, allowed, stop.signal);
    await ready;
    stop.abort();
    expect(await running).toMatchObject({ status: 'interrupted' });
    await hand.run({ command: 'print' }, allowed, new AbortController().signal);
    expect(mounted).toBe(5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('limits directory enumeration and abandons an uncooperative invocation at the deadline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stp-bash-deadline-'));
  const stop = new AbortController();
  let began!: () => void;
  const entered = new Promise<void>((resolve) => { began = resolve; });
  let mounted = 0;
  const stat = async () => ({ isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o700, size: 0, mtime: new Date(0) });
  class FakeVolume {
    constructor() { mounted++; }
    stat = stat;
    lstat = stat;
    async writeFile() {}
    getAllPaths() { throw new Error('unbounded overlay scan'); }
  }
  class FakeBash {
    constructor(private config: BashOptions) {}
    async exec(script: string) {
      if (script === 'list') {
        await this.config.fs!.readdir('/workspace');
      } else if (script === 'many') {
        const fs = this.config.fs!;
        for (let i = 0; i < 4097; i++) await fs.writeFile(`/workspace/file-${i}`, '');
        fs.getAllPaths();
      } else if (script === 'wait') {
        began();
        await new Promise(() => {});
      }
      return { exitCode: 0, stdout: 'done', stderr: '', env: {} };
    }
  }
  try {
    // Advance the monotonic budget while walking, without wall-clock timing assertions.
    for (let i = 0; i < 8; i++) await writeFile(join(root, `ordinary-${i}`), '');
    const clock = vi.spyOn(performance, 'now');
    let step = 0;
    clock.mockImplementation(() => step++ * 60);
    const hand = createBashHand({ root }, options,
      async () => ({ Bash: FakeBash, decodeBytesToUtf8, OverlayFs: FakeVolume as unknown as new () => IFileSystem }));
    expect(await hand.run({ command: 'list' }, allowed, stop.signal))
      .toMatchObject({ status: 'error', text: 'E2BIG: The bash listing limit was reached' });
    clock.mockReturnValue(0);
    expect(await hand.run({ command: 'many' }, allowed, stop.signal)).toMatchObject({ status: 'error', text: expect.stringContaining('E2BIG') });
    clock.mockRestore();
    vi.useFakeTimers();
    const pending = hand.run({ command: 'wait' }, allowed, stop.signal);
    await entered;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toMatchObject({ status: 'error', text: 'The bash time limit expired.' });
    expect(await hand.run({ command: 'next' }, allowed, stop.signal)).toMatchObject({ status: 'ok' });
    expect(mounted).toBe(4);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
