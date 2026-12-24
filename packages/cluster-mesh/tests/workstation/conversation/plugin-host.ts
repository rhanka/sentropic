// The public mod calls used by the lab, with a manual clock and a synthetic request.
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach } from 'vitest';
import { register } from '../../../assets/claude-live-text/hooks/register.js';
import { SESSION, temporaryFolder } from './fixtures.js';

type Piece = { kind: string; index?: number; text?: string };
type Hook = (host: unknown, event: unknown, next: (event: unknown) => AsyncGenerator<Piece>) => AsyncGenerator<Piece>;
type Observer = (host: unknown, event: unknown, next: (event: unknown) => Promise<unknown>) => unknown;
export const piece = (text: string, index = 0): Piece => ({ kind: 'text', index, text });

const pendingSteps = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const end of pendingSteps) await end();
});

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
  const read = (ext = 'live') => JSON.parse(readFileSync(file(ext), 'utf8'));
  const calls: string[] = [];
  const early: string[] = [];
  const requests: unknown[] = [];
  const timers: { at: number; run: () => void }[] = [];
  const faults = new Set<string>();
  let now = Date.now();
  let passed = false;
  let onWrite: () => void | Promise<void> = () => {};
  let onRename = () => {};
  let beforeList = () => {};
  let beforePiece: (index: number) => Promise<void> | void = () => {};
  const call = (name: string) => {
    if (!passed) early.push(name);
    if (calls.push(name) === failAt || faults.delete(name)) throw new Error(name);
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
      after(ms: number, run: () => void) {
        call('timer');
        const timer = { at: now + ms, run };
        timers.push(timer);
        return { cancel() {
          const i = timers.indexOf(timer);
          if (i >= 0) timers.splice(i, 1);
        } };
      },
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
      write: api('write', async (path: string, raw: string, options: { ifVersion: number }) => {
        if (options?.ifVersion !== 0 || (path !== file('part') &&
            !(path.startsWith(file('')) && /^[a-f0-9-]{36}\.part$/.test(path.slice(file('').length))))) {
          throw new Error('expected exclusive creation');
        }
        if (existsSync(path)) return { isSet: false, version: lstatSync(path).ino };
        writeFileSync(path, raw, { flag: 'wx', mode: 0o600 });
        const version = lstatSync(path).ino;
        await onWrite();
        return { isSet: true, version };
      }),
      remove: api('remove', (path: string, options: { ifVersion: number }) => {
        if (existsSync(path) && options.ifVersion === lstatSync(path).ino) unlinkSync(path);
      }),
      rename: api('rename', (from: string, to: string) => {
        renameSync(from, to);
        onRename();
      }),
    },
  };
  const events: string[] = [];
  let step!: Hook;
  const observers = new Map<string, Observer>();
  register((name: string, hook: Hook & Observer) => {
    events.push(name);
    if (name === 'turn.step') step = hook;
    else observers.set(name, hook);
  });

  function fire(name: string, fields: object, answer: Promise<unknown> = Promise.resolve({})) {
    const event = new Proxy(Object.freeze(fields), {
      get(target, field, receiver) {
        call(String(field));
        return Reflect.get(target, field, receiver);
      },
    });
    passed = false;
    const received: unknown[] = [];
    const result = observers.get(name)?.(engine, event, original => {
      received.push(original === event);
      return answer;
    });
    passed = true;
    return { received, unchanged: result === answer };
  }
  const state = (status = 'waiting', waitingFor = 'permission prompt') =>
    fire('session.state', { status, waitingFor: status === 'waiting' ? waitingFor : undefined });
  const permission = (fields = {}, answer?: Promise<unknown>) => fire('classic.PermissionRequest', {
    session_id: SESSION, prompt_id: 'prompt-1', tool_name: 'Bash', tool_input: { command: 'ls' }, ...fields,
  }, answer);

  let end = async () => {};
  let abort = () => {};
  // Feeding pieces leaves the stream open so the clock can advance during a step.
  async function run(pieces: Piece[], agentId?: string, exit?: 'break' | 'throw' | 'end') {
    await end();
    const stop = new AbortController();
    abort = () => stop.abort();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let fed!: () => void;
    const ready = new Promise<void>(resolve => { fed = resolve; });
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
      for (const [i, part] of sent.entries()) {
        await setImmediate();
        await beforePiece(i);
        passed = false;
        yield part;
      }
      fed();
      if (exit === 'throw') throw new Error('engine stopped');
      if (!exit) await pending;
    }
    const output: number[] = [];
    const consume = (async () => {
      for await (const part of step(engine, input, Object.assign(next, { signal: stop.signal }))) {
        passed = true;
        output.push(sent.indexOf(part));
        if (exit === 'break' && output.length === sent.length) break;
      }
    })();
    end = async () => { pendingSteps.delete(end); release(); await consume; };
    if (!exit) pendingSteps.add(end);
    await (exit ? consume : Promise.race([ready, consume]));
    await setImmediate();
    return output;
  }
  async function advance(ms: number) {
    now += ms;
    while (timers.length && timers[0]!.at <= now) timers.shift()!.run();
    await setImmediate();
  }
  return { dir, file, ask, withdraw, read, calls, early, events, requests, run, advance, timers, faults,
    permission, state, now: () => now,
    end: () => end(), abort: () => abort(), afterRename(fn: () => void) { onRename = fn; },
    beforePiece(fn: typeof beforePiece) { beforePiece = fn; },
    beforeList(fn: () => void) { beforeList = fn; }, afterWrite(fn: typeof onWrite) { onWrite = fn; } };
}
