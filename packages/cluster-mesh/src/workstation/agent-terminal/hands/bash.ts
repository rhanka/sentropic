// SPDX-License-Identifier: Apache-2.0
import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { resolve, posix } from 'node:path';
import { loadBash, type IFileSystem } from './bash-port.js';
import { loadWorkstationPolicy } from '../../lane-pilot/policy.js';
import type { ClosedSpaceOptions } from './closed-space.js';
import { at, inside, locate, MAX_FILE_BYTES, readInside, Refusal, withDirectory, type Folder } from './folder.js';
import { defineHand, result, RESULT_BYTES } from './hand.js';
import { maskTerminalOutput } from './text.js';

const MOUNT = '/workspace';
export const BASH_TIMEOUT_MS = 30_000;
const COPY_ENTRIES = 4096;
const MAX_MEMORY = 32 * 1024 * 1024;
type Volume = { fs: IFileSystem; files: Set<string>; paths: Set<string>; directoryMetadata: Map<string, { mode?: number; mtime?: Date }> };

type BashPackage = Awaited<ReturnType<typeof loadBash>>;
const denied = (): never => {
  throw Object.assign(new Refusal('EACCES: path is outside the bash workspace or protected'), { code: 'EACCES' });
};

const fsError = (code: string, message: string) => Object.assign(new Refusal(message), { code });
const encodingOf = (opts?: string | { encoding?: string | null }) =>
  /^(latin-?1|binary)$/i.test(typeof opts === 'string' ? opts : opts?.encoding ?? '') ? 'latin1' : 'utf8';

function guardedFs(volume: Volume, folder: Folder,
  masks: readonly string[], signal: AbortSignal, deadline: number,
  decodeBytesToUtf8: BashPackage['decodeBytesToUtf8']): IFileSystem {
  const { fs, files, paths, directoryMetadata } = volume;
  const hidden = masks.flatMap((mask) => {
    const written = resolve(folder.root, mask);
    try { return [written, realpathSync(written)]; }
    catch { return [written]; }
  }).filter((path) => Boolean(inside(folder.root, path)));
  const checkTime = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw fsError('ETIMEDOUT', 'The bash time limit expired.');
  };
  const relativePath = (path: string) => path.slice(MOUNT.length + 1) || '.';
  const check = (path: string, root = false): string => {
    checkTime();
    if (!path.startsWith('/') || path.length > 4096 || path.includes('\0')) return denied();
    const normalized = posix.resolve('/', path);
    if (root && normalized === '/') return normalized;
    if (normalized !== MOUNT && !normalized.startsWith(`${MOUNT}/`)) {
      throw fsError('ENOENT', 'Path is outside the bash workspace');
    }
    const rel = relativePath(normalized), written = resolve(folder.root, rel);
    try {
      const place = locate(folder, rel, true);
      if (place.path !== written || hidden.some((mask) => inside(mask, written) !== null)) return denied();
      for (let host = written; host !== folder.root; host = resolve(host, '..')) {
        let entry;
        try { entry = lstatSync(host, { throwIfNoEntry: false }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error; }
        if (entry?.isSymbolicLink() || (entry && !entry.isDirectory() && (!entry.isFile() || entry.nlink > 1))) return denied();
      }
    } catch (error) {
      if (error instanceof Refusal) return denied();
      throw error;
    }
    return normalized;
  };
  const visible = (path: string): boolean => {
    try { check(path, true); return true; }
    catch { checkTime(); return false; }
  };
  const startListing = () => {
    const until = Math.min(deadline, performance.now() + 250);
    let remaining = COPY_ENTRIES;
    return (cost = 1) => {
      checkTime();
      remaining -= cost;
      if (remaining < 0 || performance.now() >= until) throw fsError('E2BIG', 'The bash listing limit was reached');
    };
  };
  const readHost = (path: string) => {
    try { return readInside({ root: folder.root, single: true }, relativePath(path), MAX_FILE_BYTES); }
    catch (error) {
      if (error instanceof Refusal) return denied();
      throw error;
    }
  };
  const read = async (path: string) => {
    const name = check(path);
    if (files.has(name)) return fs.readFileBuffer(name);
    await fs.stat(name); // Honor overlay deletion and directory whiteouts.
    return readHost(name).bytes;
  };
  const remember = (name: string) => {
    for (let path = name; path !== MOUNT && path !== '/'; path = posix.dirname(path)) paths.add(path);
  };
  const write: IFileSystem['writeFile'] = async (path, content, opts) => {
    const name = check(path);
    await fs.writeFile(name, content, opts);
    files.add(name);
    remember(name);
  };
  const stat: IFileSystem['stat'] = async (path) => {
    const name = check(path, true), info = await fs.stat(name);
    return info.isDirectory ? { ...info, ...directoryMetadata.get(name) } : info;
  };
  const metadata = async (path: string, value: { mode?: number; mtime?: Date }, apply: (name: string) => Promise<void>) => {
    const name = check(path);
    if (!files.has(name)) {
      const info = await fs.stat(name);
      if (info.isDirectory) {
        directoryMetadata.set(name, { ...directoryMetadata.get(name), ...value });
        return;
      }
      await write(name, readHost(name).bytes);
      await fs.chmod(name, info.mode);
    }
    await apply(name);
  };
  const listTypes: NonNullable<IFileSystem['readdirWithFileTypes']> = async (path) => {
    const dir = check(path, true);
    if (!(await fs.stat(dir)).isDirectory) throw fsError('ENOTDIR', 'Path is not a directory');
    const step = startListing();
    const names = new Set<string>();
    if (dir === '/') names.add(posix.basename(MOUNT));
    else {
      try {
        withDirectory(folder, relativePath(dir), false, (fd) => {
          const stream = opendirSync(at(fd, '.'));
          try {
            for (let entry = stream.readSync(); entry; entry = stream.readSync()) {
              step();
              if (visible(posix.join(dir, entry.name))) names.add(entry.name);
            }
          } finally { stream.closeSync(); }
        });
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      for (const candidate of paths) {
        step();
        if (posix.dirname(candidate) === dir && visible(candidate)) names.add(posix.basename(candidate));
      }
    }
    const items = [];
    for (const name of [...names].sort()) {
      step(0);
      try {
        const { isDirectory, isFile, isSymbolicLink } = await fs.lstat(check(posix.join(dir, name), true));
        if (!isSymbolicLink) items.push({ name, isDirectory, isFile, isSymbolicLink });
      } catch (error) {
        if (!['ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
    return items;
  };
  const remove: IFileSystem['rm'] = async (path, opts) => {
    const name = check(path);
    if (name === MOUNT) return denied();
    if (!opts?.recursive && await fs.exists(name) && (await fs.stat(name)).isDirectory && (await listTypes(name)).length) {
      throw fsError('ENOTEMPTY', 'Directory is not empty');
    }
    await fs.rm(name, { ...opts, recursive: true });
    for (const candidate of paths) {
      if (candidate === name || candidate.startsWith(`${name}/`)) {
        paths.delete(candidate);
        files.delete(candidate);
      }
    }
    for (const candidate of directoryMetadata.keys()) {
      if (candidate === name || candidate.startsWith(`${name}/`)) directoryMetadata.delete(candidate);
    }
  };
  const mkdir: IFileSystem['mkdir'] = async (path, opts) => {
    const name = check(path);
    await fs.mkdir(name, opts);
    remember(name);
  };
  const copy = async (source: string, destination: string, recursive = false) => {
    const from = check(source), to = check(destination);
    if (from === to) return;
    if (to.startsWith(`${from}/`) || from.startsWith(`${to}/`)) return denied();
    let remaining = COPY_ENTRIES;
    async function visit(src: string, dst: string) {
      if (--remaining < 0) throw fsError('E2BIG', 'Too many entries to copy');
      const info = await stat(src);
      if (info.isDirectory) {
        if (!recursive) throw fsError('EISDIR', 'Use a recursive copy');
        await mkdir(dst, { recursive: true });
        directoryMetadata.set(check(dst), { mode: info.mode });
        for (const { name } of await listTypes(src)) await visit(posix.join(src, name), posix.join(dst, name));
      } else {
        await write(dst, await read(src));
        await fs.chmod(check(dst), info.mode);
      }
    }
    await visit(from, to);
  };

  return {
    readFile: async (path, opts) => {
      const bytes = Buffer.from(await read(path)).toString('latin1');
      return encodingOf(opts) === 'latin1' ? bytes : decodeBytesToUtf8(bytes);
    },
    readFileBytes: async (path) => Buffer.from(await read(path)).toString('latin1'),
    readFileBuffer: read,
    writeFile: write,
    appendFile: async (path, content, opts) => {
      const name = check(path);
      if (files.has(name)) return fs.appendFile(name, content, opts);
      if (!await fs.exists(name)) return write(name, content, opts);
      const { bytes, mode } = readHost(name);
      const added = typeof content === 'string' ? Buffer.from(content, encodingOf(opts)) : content;
      await write(name, Buffer.concat([bytes, added]));
      await fs.chmod(name, mode);
    },
    exists: async (path) => visible(path) && fs.exists(check(path, true)),
    stat,
    lstat: async (path) => {
      const name = check(path, true), info = await fs.lstat(name);
      return info.isDirectory ? { ...info, ...directoryMetadata.get(name) } : info;
    },
    mkdir,
    createExclusive: fs.createExclusive && (async (path, opts) => {
      const name = check(path);
      await fs.createExclusive!(name, opts);
      if (!opts.directory) files.add(name);
      remember(name);
    }),
    readdir: async (path) => (await listTypes(path)).map(({ name }) => name),
    readdirWithFileTypes: listTypes,
    rm: remove,
    cp: (source, destination, opts) => copy(source, destination, opts?.recursive),
    mv: async (source, destination) => {
      const src = check(source), dst = check(destination);
      if (src === MOUNT || dst === MOUNT) return denied();
      if (src === dst) return;
      await copy(src, dst, true);
      await remove(src, { recursive: true });
    },
    resolvePath: (base, path) => posix.resolve(base, path),
    getAllPaths: () => {
      const step = startListing(), found = ['/', MOUNT];
      for (const path of paths) {
        step();
        if (visible(path)) found.push(path);
      }
      return found;
    },
    chmod: async (path, mode) => metadata(path, { mode }, (name) => fs.chmod(name, mode)),
    symlink: async () => denied(),
    link: async () => denied(),
    readlink: async () => denied(),
    realpath: async (path) => check(await fs.realpath(check(path, true)), true),
    utimes: async (path, atime, mtime) => metadata(path, { mtime }, (name) => fs.utimes(name, atime, mtime)),
  };
}

function scriptOf(command: unknown): string {
  const script = String(command);
  if (!script.trim() || Buffer.byteLength(script) > RESULT_BYTES) throw new Refusal('A bash script of 1 to 65536 bytes is required');
  return script;
}

export function createBashHand(folder: Folder, options: ClosedSpaceOptions = {}, load = loadBash) {
  let volume: Volume | undefined;
  return defineHand({
    name: 'bash', verb: 'bash', asks: 'nothing',
    description: 'Run bash pipelines in an offline shell. Reads the workspace and keeps writes in memory. Use git for repository history.',
    properties: { command: { type: 'string', description: 'Bash script to execute in the workspace' } },
    required: ['command'],
    preview: ({ command }) => {
      return { target: scriptOf(command) };
    },
    async run({ command }, _verdict, signal) {
      const script = scriptOf(command);
      const loaded = options.policy ? { ok: true as const, policy: options.policy } : loadWorkstationPolicy({ env: options.env });
      if (!loaded.ok) throw new Refusal(loaded.reason);
      let pkg: BashPackage;
      try { pkg = await load(); }
      catch { throw new Refusal('The @sentropic/bash package could not be loaded'); }
      const current = volume ??= { fs: new pkg.OverlayFs({ root: folder.root, mountPoint: MOUNT, allowSymlinks: false,
        maxMemoryBytes: MAX_MEMORY, maxFileReadSize: MAX_FILE_BYTES }), files: new Set(), paths: new Set(), directoryMetadata: new Map() };
      const deadline = performance.now() + BASH_TIMEOUT_MS;
      const controller = new AbortController();
      const discard = () => { if (volume === current) volume = undefined; };
      const stop = () => { discard(); controller.abort(signal.reason); };
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      const timer = setTimeout(() => { discard(); controller.abort(); }, BASH_TIMEOUT_MS).unref();
      const combined = controller.signal;
      let onAbort: (() => void) | undefined;
      try {
        combined.throwIfAborted();
        const fs = guardedFs(current, folder, loaded.policy.dlpMasks, combined, deadline, pkg.decodeBytesToUtf8);
        const shell = new pkg.Bash({ fs, cwd: MOUNT, env: { HOME: MOUNT },
          executionLimitProfile: 'contain', executionLimits: { maxOutputSize: RESULT_BYTES }, python: false, javascript: false });
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(combined.reason);
          combined.addEventListener('abort', onAbort, { once: true });
        });
        const end = await Promise.race([shell.exec(script, { signal: combined, timeoutMs: BASH_TIMEOUT_MS }), aborted]);
        combined.throwIfAborted();
        if (end.exitCode === 124 || performance.now() >= deadline) discard();
        if (performance.now() >= deadline || (end.exitCode === 124 && end.stderr === 'bash: execution aborted\n')) {
          return { ...result('error', 'The bash time limit expired.'), exitCode: 124 };
        }
        const stdout = end.stdoutKind === 'bytes' ? pkg.decodeBytesToUtf8(end.stdout) : end.stdout;
        const output = [stdout, end.stderr]
          .map(maskTerminalOutput)
          .filter(Boolean).reduce((text, stream) => text + (text && !text.endsWith('\n') ? '\n' : '') + stream, '');
        return { ...result(end.exitCode === 0 ? 'ok' : 'error',
          end.exitCode === 0 ? output : `Bash exited with code ${end.exitCode}.\n${output}`), exitCode: end.exitCode };
      } catch (error) {
        if (combined.aborted || performance.now() >= deadline) {
          discard();
          if (!signal.aborted) return { ...result('error', 'The bash time limit expired.'), exitCode: 124 };
        }
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code && error instanceof Error && !signal.aborted) {
          const message = error.message.startsWith(code) ? error.message : `${code}: ${error.message}`;
          return result('error', maskTerminalOutput(message));
        }
        throw error;
      } finally {
        clearTimeout(timer);
        if (onAbort) combined.removeEventListener('abort', onAbort);
        signal.removeEventListener('abort', stop);
      }
    },
  });
}
