// SPDX-License-Identifier: Apache-2.0
import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { resolve, posix } from 'node:path';
import { loadBash, type IFileSystem } from './bash-port.js';
import { loadWorkstationPolicy } from '../../lane-pilot/policy.js';
import type { ClosedSpaceOptions } from './closed-space.js';
import { at, explain, inside, locate, MAX_FILE_BYTES, readInside, Refusal, SizeRefusal, withDirectory, type Folder } from './folder.js';
import { BashChanges, list, type Applied, type Plan } from './bash-change.js';
import { defineHand, result, RESULT_BYTES } from './hand.js';
import type { Lock } from './lock.js';
import type { ReadLedger } from './reading.js';
import { maskTerminalOutput, maskText } from './text.js';
import type { Hand } from '../types.js';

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

/** Refuses a path that is protected, hidden by a mask, or reached through a link. */
function protection(folder: Folder, masks: readonly string[]): (rel: string) => void {
  const hidden = masks.flatMap((mask) => {
    const written = resolve(folder.root, mask);
    try { return [written, realpathSync(written)]; }
    catch { return [written]; }
  }).filter((path) => Boolean(inside(folder.root, path)));
  return (rel) => {
    const written = resolve(folder.root, rel);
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
  };
}

function guardedFs(volume: Volume, folder: Folder, changes: BashChanges,
  protect: (rel: string) => void, signal: AbortSignal, deadline: number,
  decodeBytesToUtf8: BashPackage['decodeBytesToUtf8']): IFileSystem {
  const { fs, files, paths, directoryMetadata } = volume;
  const checkTime = () => {
    signal.throwIfAborted();
    if (changes.ended) throw fsError('EIO', 'The script has ended.');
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
    protect(relativePath(normalized));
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
      if (error instanceof SizeRefusal) throw fsError('EFBIG', error.message);
      if (error instanceof Refusal) return denied();
      throw error;
    }
  };
  const tracked = (name: string) => name.slice(MOUNT.length + 1);
  const before = (name: string) => changes.before(tracked(name), () => readHost(name).bytes);
  const read = async (path: string) => {
    const name = check(path);
    if (files.has(name)) return fs.readFileBuffer(name);
    await fs.stat(name); // Honor overlay deletion and directory whiteouts.
    return changes.read(tracked(name), () => readHost(name).bytes);
  };
  const remember = (name: string) => {
    for (let path = name; path !== MOUNT && path !== '/'; path = posix.dirname(path)) paths.add(path);
  };
  const write: IFileSystem['writeFile'] = async (path, content, opts) => {
    const name = check(path);
    const mode = before(name), known = files.has(name);
    await fs.writeFile(name, content, opts);
    if (mode !== undefined && !known) await fs.chmod(name, mode);
    files.add(name);
    remember(name);
  };
  const stat: IFileSystem['stat'] = async (path) => {
    const name = check(path, true), info = await fs.stat(name);
    return info.isDirectory ? { ...info, ...directoryMetadata.get(name) } : info;
  };
  const metadata = async (path: string, value: { mode?: number; mtime?: Date }, apply: (name: string) => Promise<void>) => {
    const name = check(path);
    before(name);
    if (value.mode !== undefined) changes.mode(tracked(name), value.mode);
    else changes.times(tracked(name));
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
    const forget = async (gone: string): Promise<void> => {
      if (!await fs.exists(gone)) return;
      if ((await fs.stat(gone)).isDirectory) for (const entry of await listTypes(gone)) await forget(posix.join(gone, entry.name));
      before(gone);
      changes.removed(tracked(gone));
    };
    await forget(name);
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
    before(name);
    await fs.mkdir(name, opts);
    remember(name);
  };
  const copy = async (source: string, destination: string, recursive = false, moving = false) => {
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
        const unchanged = !files.has(check(src));
        await write(dst, await read(src));
        if (moving) changes.moved(tracked(check(src)), tracked(check(dst)), unchanged);
        await fs.chmod(check(dst), info.mode);
      }
    }
    await visit(from, to);
  };

  /** A refused or oversized change is remembered, even when the script goes on. */
  const noted = <A extends unknown[], T>(act: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
    try { return await act(...args); }
    catch (error) {
      if (['EACCES', 'E2BIG', 'EFBIG', 'ENOSPC'].includes((error as NodeJS.ErrnoException).code ?? '')) changes.reject((error as Error).message);
      throw error;
    }
  };

  return {
    readFile: async (path, opts) => {
      const bytes = Buffer.from(await read(path)).toString('latin1');
      return encodingOf(opts) === 'latin1' ? bytes : decodeBytesToUtf8(bytes);
    },
    readFileBytes: async (path) => Buffer.from(await read(path)).toString('latin1'),
    readFileBuffer: read,
    writeFile: noted(write),
    appendFile: noted(async (path, content, opts) => {
      const name = check(path);
      if (files.has(name)) before(name);
      if (files.has(name)) return fs.appendFile(name, content, opts);
      if (!await fs.exists(name)) return write(name, content, opts);
      const { bytes, mode } = readHost(name);
      const added = typeof content === 'string' ? Buffer.from(content, encodingOf(opts)) : content;
      await write(name, Buffer.concat([bytes, added]));
      changes.read(tracked(name), () => bytes); // the old text is kept, so nothing unread is lost
      await fs.chmod(name, mode);
    }),
    exists: async (path) => visible(path) && fs.exists(check(path, true)),
    stat,
    lstat: async (path) => {
      const name = check(path, true), info = await fs.lstat(name);
      return info.isDirectory ? { ...info, ...directoryMetadata.get(name) } : info;
    },
    mkdir: noted(mkdir),
    createExclusive: fs.createExclusive && noted(async (path: string, opts: { mode: number; directory?: boolean }) => {
      const name = check(path);
      before(name);
      await fs.createExclusive!(name, opts);
      if (!opts.directory) files.add(name);
      remember(name);
    }),
    readdir: async (path) => (await listTypes(path)).map(({ name }) => name),
    readdirWithFileTypes: listTypes,
    rm: noted(remove),
    cp: noted((source, destination, opts) => copy(source, destination, opts?.recursive)),
    mv: noted(async (source, destination) => {
      const src = check(source), dst = check(destination);
      if (src === MOUNT || dst === MOUNT) return denied();
      if (src === dst) return;
      await copy(src, dst, true, true);
      await remove(src, { recursive: true });
    }),
    resolvePath: (base, path) => posix.resolve(base, path),
    getAllPaths: () => {
      const step = startListing(), found = ['/', MOUNT];
      for (const path of paths) {
        step();
        if (visible(path)) found.push(path);
      }
      return found;
    },
    chmod: noted(async (path, mode) => metadata(path, { mode }, (name) => fs.chmod(name, mode))),
    symlink: noted(async () => denied()),
    link: noted(async () => denied()),
    readlink: async () => denied(),
    realpath: async (path) => check(await fs.realpath(check(path, true)), true),
    utimes: noted(async (path, atime, mtime) => metadata(path, { mtime }, (name) => fs.utimes(name, atime, mtime))),
  };
}

function scriptOf(command: unknown): string {
  const script = String(command);
  if (!script.trim() || Buffer.byteLength(script) > RESULT_BYTES) throw new Refusal('A bash script of 1 to 65536 bytes is required');
  return script;
}

/** What a hand that may write shares with the other tools of the session. */
export interface BashWriter { readonly ledger: ReadLedger; readonly lock: Lock }
const NOTHING = 'No files changed by this call.';
const LIMITS = 'Offline Bash subset, 30 seconds. Each call starts in /workspace with fresh variables: keep cd and exports in the same script. '
  + 'No host programs, Git, Node, Python, network, curl, ln or readlink. Use the git tool for history. ';

function outcome({ done, failed, left }: Applied): string {
  if (!failed) return `Files changed by this call:\n${list(done)}`;
  return [done.length ? `Only a part of the changes was made. Nothing was rolled back.\nApplied:\n${list(done)}` : NOTHING,
    `Failed:\n${list([failed])}`, ...(left.length ? [`Not applied:\n${list(left)}`] : [])].join('\n');
}

export function createBashHand(folder: Folder, options: ClosedSpaceOptions = {}, load = loadBash, writer?: BashWriter): Hand {
  const policy = () => {
    const loaded = options.policy ? { ok: true as const, policy: options.policy } : loadWorkstationPolicy({ env: options.env });
    if (!loaded.ok) throw new Refusal(loaded.reason);
    return protection(folder, loaded.policy.dlpMasks);
  };
  const hand = defineHand({
    name: 'bash', verb: 'bash', asks: 'nothing',
    description: LIMITS + (writer ? 'Prefer create for new files and edit for existing files. Exit zero saves up to 32 changes: text files (256 KiB each), moves, deletions, new folders. Any other exit saves nothing. Read before replacing or deleting. Check the result.'
      : 'Writes disappear when this call ends: no files are kept on disk. Use create or edit to write files when those tools are available.'),
    properties: { command: { type: 'string', description: 'Bash script to execute in the workspace' } },
    required: ['command'],
    preview: ({ command }) => {
      const script = scriptOf(command);
      return { target: maskText(script) === script ? script : '(script not shown: it holds a known secret form)' };
    },
    async run({ command }, _verdict, signal, confirm) {
      const script = scriptOf(command), protect = policy();
      let pkg: BashPackage;
      try { pkg = await load(); }
      catch { throw new Refusal('The @sentropic/bash package could not be loaded'); }
      const volume: Volume = { fs: new pkg.OverlayFs({ root: folder.root, mountPoint: MOUNT, allowSymlinks: false,
        maxMemoryBytes: MAX_MEMORY, maxFileReadSize: MAX_FILE_BYTES }), files: new Set(), paths: new Set(), directoryMetadata: new Map() };
      const changes = new BashChanges(folder, writer?.ledger ?? new Map());
      const controller = new AbortController(), combined = controller.signal;
      const stop = () => controller.abort(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      let deadline = Infinity, timer: NodeJS.Timeout | undefined;
      /** The script and the writes have 30 seconds each. The time of the question counts for neither. */
      const pause = () => { clearTimeout(timer); deadline = Infinity; };
      const start = () => {
        pause();
        deadline = performance.now() + BASH_TIMEOUT_MS;
        timer = setTimeout(() => controller.abort(), BASH_TIMEOUT_MS).unref();
      };
      start();
      let onAbort: (() => void) | undefined, output = '';
      /** A call that saves nothing says so first, and names what the script had changed in memory. */
      const unsaved = async (status: 'error' | 'interrupted', text: string, exitCode?: number) => {
        changes.ended = true;
        const names = await changes.names(volume.fs, volume.files, MOUNT).catch(() => []);
        const lead = writer || names.length ? [NOTHING, ...(names.length ? [`Discarded changes:\n${list(names)}`] : [])] : [];
        return { ...result(status, [...lead, text].join('\n')), ...(exitCode !== undefined && { exitCode }) };
      };
      const gate = () => {
        if (signal.aborted) throw new Refusal('the owner stopped the call');
        if (combined.aborted || performance.now() >= deadline) throw new Refusal('The bash time limit expired.');
      };
      try {
        combined.throwIfAborted();
        const fs = guardedFs(volume, folder, changes, protect, combined, deadline, pkg.decodeBytesToUtf8);
        const shell = new pkg.Bash({ fs, cwd: MOUNT, env: { HOME: MOUNT },
          executionLimitProfile: 'contain', executionLimits: { maxOutputSize: RESULT_BYTES }, python: false, javascript: false });
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(combined.reason);
          combined.addEventListener('abort', onAbort, { once: true });
        });
        const end = await Promise.race([shell.exec(script, { signal: combined, timeoutMs: BASH_TIMEOUT_MS }), aborted]);
        combined.throwIfAborted();
        changes.ended = true;
        const stdout = end.stdoutKind === 'bytes' ? pkg.decodeBytesToUtf8(end.stdout) : end.stdout;
        output = [stdout, end.stderr]
          .map(maskTerminalOutput)
          .filter(Boolean).reduce((text, stream) => text + (text && !text.endsWith('\n') ? '\n' : '') + stream, '');
        if (performance.now() >= deadline || (end.exitCode === 124 && end.stderr === 'bash: execution aborted\n')) {
          return await unsaved('error', 'The bash time limit expired.', 124);
        }
        if (end.exitCode !== 0) return await unsaved('error', `Bash exited with code ${end.exitCode}.\n${output}`, end.exitCode);
        let plan: Plan | null = null;
        if (writer) {
          try { plan = await changes.plan(volume.fs, volume.files, MOUNT, policy()); }
          catch (error) { return await unsaved('error', `The changes were refused: ${explain(error)}\n${output}`); }
        }
        if (!writer) {
          const names = await changes.names(volume.fs, volume.files, MOUNT).catch(() => null);
          if (names?.length === 0) return { ...result('ok', output), exitCode: 0 };
          const note = `Offline bash writes nothing to disk: use create or edit when available.\n`
            + (names ? `Discarded changes:\n${list(names)}` : 'Its discarded changes could not be listed.');
          return { ...result('ok', output ? `${note}\n${output}` : note), exitCode: 0 };
        }
        if (!plan) return { ...result('ok', output), exitCode: 0 };
        const { target, diff, detail } = plan;
        gate();
        pause();
        const accepted = confirm && await Promise.race([confirm({ target, detail, diff }, combined), aborted]);
        gate();
        if (!accepted) return await unsaved('error', `The owner refused these changes. Do not look for another way to do it.\n${output}`);
        start();
        const agreed = plan, applied = await writer.lock(() => changes.apply(agreed, policy(), gate), combined);
        return { ...result(applied.failed ? 'error' : 'ok', `${outcome(applied)}\n${output}`), exitCode: applied.failed ? 1 : 0 };
      } catch (error) {
        if (signal.aborted) return await unsaved('interrupted', 'Stopped.');
        if (combined.aborted || performance.now() >= deadline) return await unsaved('error', 'The bash time limit expired.', 124);
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
        const message = error instanceof Error && code && !(error instanceof Refusal) ? error.message : explain(error);
        return await unsaved('error', maskTerminalOutput(`${code && !message.startsWith(code) ? `${code}: ` : ''}${message}\n${output}`).trimEnd());
      } finally {
        clearTimeout(timer);
        if (onAbort) combined.removeEventListener('abort', onAbort);
        signal.removeEventListener('abort', stop);
      }
    },
  });
  return writer ? { ...hand, scratch: createBashHand(folder, options, load) } : hand;
}
