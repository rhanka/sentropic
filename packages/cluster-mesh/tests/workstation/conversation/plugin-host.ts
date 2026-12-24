// The public mod calls used by the lab, with a manual clock and a synthetic request.
import {
  lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { register } from '../../../assets/claude-live-text/hooks/register.js';
import { SESSION, temporaryFolder } from './fixtures.js';

type Piece = { kind: string; index?: number; text?: string };
type Hook = (host: unknown, event: unknown, next: (event: unknown) => AsyncGenerator<Piece>) => AsyncGenerator<Piece>;
export const piece = (text: string, index = 0): Piece => ({ kind: 'text', index, text });

/** Detect work before yield independently of exceptions: the mod swallows its own failures. */
export function host(failAt = -1, reject = false, root = temporaryFolder()) {
  const dir = join(root, 'sentropic', 'live-text');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const file = (ext: string) => join(dir, SESSION + '.' + ext);
  const ask = () => {
    writeFileSync(file('want'), '', { mode: 0o600 });
    utimesSync(file('want'), new Date(now), new Date(now));
  };
  const withdraw = () => { for (const name of readdirSync(dir)) unlinkSync(join(dir, name)); };
  const read = () => JSON.parse(readFileSync(file('live'), 'utf8'));
  const calls: string[] = [];
  const early: string[] = [];
  const requests: unknown[] = [];
  const timers: { at: number; run: () => void }[] = [];
  let now = Date.now();
  let passed = false;
  let version = 0;
  let onWrite = () => {};
  let beforeList = () => {};
  const call = (name: string) => {
    if (!passed) early.push(name);
    if (calls.push(name) === failAt) throw new Error(name);
  };
  const api = <T extends unknown[], R>(name: string, fn: (...args: T) => R) => (...args: T) => {
    if (!reject) call(name);
    return (async () => {
      if (reject) call(name);
      return fn(...args);
    })();
  };
  const engine = {
    session: { id: api('id', () => SESSION), info: api('info', () => ({ promptId: 'prompt-1' })) },
    env: { get: api('env', (name: string) => name === 'XDG_CONFIG_HOME' ? root : undefined) },
    clock: {
      now: api('now', () => now),
      after(ms: number, run: () => void) { call('timer'); timers.push({ at: now + ms, run }); },
    },
    fs: {
      stat: api('stat', (path: string, options?: { resolve: boolean }) => {
        const s = lstatSync(path);
        return { kind: s.isDirectory() ? 'dir' : 'file', isLink: s.isSymbolicLink(), size: s.size,
          realPath: options?.resolve ? realpathSync(path) : undefined, mtimeMs: s.mtimeMs, version: s.ino };
      }),
      list: api('list', (path: string) => {
        beforeList();
        return readdirSync(path).map(name => {
          const s = lstatSync(join(path, name));
          return { name, kind: s.isFile() ? 'file' : 'other', isLink: s.isSymbolicLink(), size: s.size, mtimeMs: s.mtimeMs };
        });
      }),
      write: api('write', (path: string, raw: string, options: { ifVersion: number }) => {
        if (options?.ifVersion !== 0 || path !== file('part')) throw new Error('expected exclusive creation');
        writeFileSync(path, raw, { flag: 'wx', mode: 0o600 });
        onWrite();
        return { isSet: true, version: ++version };
      }),
      remove: api('remove', (path: string, options: { ifVersion: number }) => {
        if (options.ifVersion === version) unlinkSync(path);
      }),
      rename: api('rename', (from: string, to: string) => renameSync(from, to)),
    },
  };
  const events: string[] = [];
  let step!: Hook;
  register((name: string, hook: Hook) => { events.push(name); step = hook; });

  async function run(pieces: Piece[], agentId?: string) {
    const request = Object.freeze({ index: 0, turnId: 't', model: 'test', effort: 'high', messageCount: 3, agentId });
    const observed = <T extends object>(obj: T) => new Proxy(obj, { get(target, field, receiver) {
      if (field !== 'then') call(String(field));
      return Reflect.get(target, field, receiver);
    } });
    passed = false;
    const input = observed(request);
    const sent = pieces.map(p => observed(Object.freeze(p)));
    async function* next(event: unknown) {
      requests.push(event === input ? request : 'changed');
      for (const part of sent) { await setImmediate(); passed = false; yield part; }
    }
    const output: number[] = [];
    for await (const part of step(engine, input, next)) {
      passed = true;
      output.push(sent.indexOf(part));
    }
    await setImmediate();
    return output;
  }
  async function advance(ms: number) {
    now += ms;
    while (timers.length && timers[0]!.at <= now) timers.shift()!.run();
    await setImmediate();
  }
  return { dir, file, ask, withdraw, read, calls, early, events, requests, run, advance,
    beforeList(fn: () => void) { beforeList = fn; }, afterWrite(fn: () => void) { onWrite = fn; } };
}
