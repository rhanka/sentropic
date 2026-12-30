// The public mod calls used by the lab, with a manual clock and a synthetic request.
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import { afterEach } from 'vitest';
import { fixtureGrant, fixtureSource, SESSION, temporaryFolder } from './fixtures.js';

type Piece = { kind: string; index?: number; text?: string };
type Hook = (host: unknown, event: unknown, next: (event: unknown) => AsyncGenerator<Piece>) => AsyncGenerator<Piece>;
type Observer = (host: unknown, event: unknown, next: (event: unknown) => Promise<unknown>) => unknown;
export const piece = (text: string, index = 0): Piece => ({ kind: 'text', index, text });

// Claude reads the source before it calls register. A JS callback alone cannot
// tell a computed event name or an indirect handler from an inline one.
export function checkRegistration(source: string) {
  const file = ts.createSourceFile('register.js', source, ts.ScriptTarget.Latest, true);
  const functions = file.statements.filter(ts.isFunctionDeclaration);
  const helpers = new Set(functions.filter(fn => fn.parameters[0]?.name.getText() === '$').map(fn => fn.name?.text));
  const on = functions.find(fn => fn.name?.text === 'register')?.parameters[0]?.name;
  if (!on || !ts.isIdentifier(on) || on.text !== 'on') throw new Error('expected register(on)');

  // The module only needs direct $.service.method(...) calls. Taking a
  // reference to either object would let an indirect call escape the check.
  function hostCall(host: ts.Identifier) {
    const service = host.parent;
    const method = service.parent;
    return ts.isPropertyAccessExpression(service) && service.expression === host &&
      ts.isPropertyAccessExpression(method) && method.expression === service &&
      ts.isCallExpression(method.parent) && method.parent.expression === method;
  }
  function visit(node: ts.Node) {
    const parent = node.parent;
    if (ts.isIdentifier(node) && node.text === 'on' && node !== on) {
      if (!ts.isCallExpression(parent) || parent.expression !== node) throw new Error('call on() directly');
      const [name, hook] = parent.arguments;
      if (!name || !ts.isStringLiteral(name)) throw new Error('the event name passed to on() is not a string literal');
      if (!hook || !(ts.isFunctionExpression(hook) || ts.isArrowFunction(hook))) {
        throw new Error('on() needs an inline function');
      }
      if (hook.parameters[0]?.name.getText() !== '$') throw new Error('expected $ as the first hook parameter');
    }
    if (ts.isIdentifier(node) && node.text === '$' && !ts.isParameter(parent) && !hostCall(node) &&
        !(ts.isCallExpression(parent) && parent.arguments[0] === node &&
          ts.isIdentifier(parent.expression) && helpers.has(parent.expression.text))) {
      throw new Error('$ may only be passed to a top-level function');
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

// The isolated Node checks copy sources into pkg/ beside the unpacked npm
// candidate in package/. The workspace checks exercise the source assets.
const source = new URL('../../../', import.meta.url);
const packed = new URL('../package/', source);
export const pluginPackage = process.env.CI_PACKAGE_CANDIDATES && existsSync(new URL('package.json', packed))
  ? packed : source;
export const modulePath = new URL('assets/claude-live-text/hooks/register.js', pluginPackage);
const { register } = await import(modulePath.href);
let checked = false;
// Opaque versions follow size and times. Invalidate the destination on rename
// even when the test filesystem rounds both changes to the same clock tick.
const versions = new Map<string, { stamp: string; version: number }>();
let serial = 0;
function versionOf(path: string, stat = lstatSync(path)) {
  const stamp = [stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
  const previous = versions.get(path);
  if (previous?.stamp === stamp) return previous.version;
  versions.set(path, { stamp, version: ++serial });
  return serial;
}

const pendingSteps = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const end of pendingSteps) await end();
  versions.clear();
});

/** Detect work before yield independently of exceptions: the mod swallows its own failures. */
export function host(failAt = -1, reject = false, root = temporaryFolder(), registerPlugin = register) {
  if (!checked) {
    checkRegistration(readFileSync(modulePath, 'utf8'));
    checked = true;
  }
  const dir = join(root, 'sentropic', 'live-text');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  let sessionId = SESSION;
  const file = (ext: string) => join(dir, sessionId + '.' + ext);
  const ask = (notices = false, grant = fixtureGrant) => {
    writeFileSync(file('want'), grant + (notices ? '?' : ''), { mode: 0o600 });
    utimesSync(file('want'), new Date(now), new Date(now));
    writeFileSync(file('lease'), '', { mode: 0o600 });
    utimesSync(file('lease'), new Date(now), new Date(now));
    now++; // A later dispatch can prove the marker preceded it.
  };
  const detach = () => {
    unlinkSync(file('want'));
    unlinkSync(file('lease'));
  };
  const withdraw = () => { for (const name of readdirSync(dir)) unlinkSync(join(dir, name)); };
  const read = (ext = 'live') => JSON.parse(readFileSync(file(ext), 'utf8'));
  const calls: string[] = [];
  const early: string[] = [];
  const requests: unknown[] = [];
  const timers: { at: number; run: () => void }[] = [];
  const faults = new Set<string>();
  let now = Date.now() + 1;
  let arrival = () => now;
  let passed = false;
  let onWrite: () => void | Promise<void> = () => {};
  let onRename = () => {};
  let beforeList = () => {};
  let beforePiece: (index: number) => Promise<void> | void = () => {};
  let afterYield: (index: number) => Promise<void> | void = () => {};
  // Claude goes on without a permission hook that spent ten seconds of its own
  // time. An open call to the host is not its own time, except for the clock.
  const held = new Set<{ spent: number; stop: AbortController }>();
  let open = 0;
  const call = (name: string) => {
    if (!passed) early.push(name);
    if (calls.push(name) === failAt || faults.delete(name)) throw new Error(name);
  };
  const api = <T extends unknown[], R>(name: string, fn: (...args: T) => R) => (...args: T) => {
    if (!reject) call(name);
    return (async () => {
      if (reject) call(name);
      const counted = name !== 'now';
      if (counted) open++;
      try { return await fn(...args); } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error(`$.fs.${name} failed: ENOENT`);
        throw error;
      } finally { if (counted) open--; }
    })();
  };
  type Ended = { done: true; value?: { code: number } };
  const children: { argv: readonly string[]; until: number; alive: boolean;
    exit: (code?: number) => void; failRead: () => void }[] = [];
  /** A silent child. Its last argument is its life in seconds. */
  const spawn = ({ argv }: { argv: readonly string[] }) => {
    call('spawn');
    let settle!: (ended: Ended) => void;
    let failRead!: () => void;
    const ended = new Promise<Ended>((resolve, reject) => {
      settle = resolve;
      failRead = () => reject(new Error('child read refused'));
    });
    const child = { argv, until: now + Number(argv.at(-1)) * 1000, alive: true, exit(code?: number) {
      child.alive = false;
      settle({ done: true, value: code === undefined ? undefined : { code } });
    }, failRead };
    children.push(child);
    return { next: api('child', () => ended), return: async () => { child.exit(); return { done: true }; } };
  };
  let percentage: number | undefined;
  let transcript = root.endsWith('/.config')
    ? join(root, '..', '.claude', 'projects', '-work', SESSION + '.jsonl') : fixtureSource.transcript.path;
  const probe = api('probe', (argv: string[]) => {
    const path = argv.at(-1)!;
    const { dev, ino, birthtimeNs } = path === fixtureSource.transcript.path
      ? fixtureSource.transcript : lstatSync(path, { bigint: true });
    return { exitCode: 0, stderr: '', stdout: ['777', dev, ino, birthtimeNs].join(':') + '\n' };
  });
  const engine = {
    process: { hookEnv: api('env', () => ({ CLAUDE_PID: '4242' })), run: probe, spawn },
    session: {
      id: api('id', () => sessionId), info: api('info', () => ({ promptId: 'prompt-1' })),
      usage: api('usage', (options: { breakdown: string }) => {
        if (options.breakdown !== 'summary') throw new Error('unexpected breakdown');
        return { context: { breakdown: { percentage } } };
      }),
    },
    env: { get: api('env', (name: string) => name === 'XDG_CONFIG_HOME' ? root : undefined) },
    clock: {
      now: api('now', () => now),
      after(ms: number, run: () => void) {
        call('timer');
        const timer = { at: now + ms, run };
        timers.push(timer);
        timers.sort((a, b) => a.at - b.at);
        return { cancel() {
          const i = timers.indexOf(timer);
          if (i >= 0) timers.splice(i, 1);
        } };
      },
    },
    fs: {
      stat: api('stat', (path: string, options?: { resolve: boolean }) => {
        const entry = lstatSync(path);
        const isLink = entry.isSymbolicLink();
        const s = isLink ? statSync(path, { throwIfNoEntry: false }) ?? entry : entry;
        return { kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other', isLink, size: s.size,
          realPath: options?.resolve ? realpathSync(path) : undefined, mtimeMs: s.mtimeMs, version: versionOf(path, s) };
      }),
      read: api('read', (path: string) => readFileSync(path, 'utf8')),
      list: api('list', (path: string) => {
        beforeList();
        return readdirSync(path).map(name => {
          const s = lstatSync(join(path, name));
          if (s.isSymbolicLink()) return { name, kind: 'other', isLink: true, size: 0, mtimeMs: 0 };
          return { name, kind: s.isFile() ? 'file' : 'other', isLink: s.isSymbolicLink(), size: s.size, mtimeMs: s.mtimeMs };
        });
      }),
      write: api('write', async (path: string, raw: string, options: { ifVersion: number }) => {
        const pane = path === join(root, 'sentropic', 'pane', sessionId + '.part');
        if (options?.ifVersion !== 0 || (!pane && path !== file('part') &&
            !(path.startsWith(file('')) && /^[a-f0-9-]{36}\.part$/.test(path.slice(file('').length))))) {
          throw new Error('expected exclusive creation');
        }
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('refused link');
        if (existsSync(path)) return { isSet: false, version: versionOf(path) };
        writeFileSync(path, raw, { flag: 'wx', mode: 0o600 });
        const version = versionOf(path);
        await onWrite();
        return { isSet: true, version };
      }),
      remove: api('remove', (path: string, options?: { ifVersion: number }) => {
        if (options) {
          const version = existsSync(path) ? versionOf(path) : 0;
          if (!version || version !== options.ifVersion) return { isDeleted: false, version };
        }
        unlinkSync(path);
        versions.delete(path);
        return { isDeleted: true, version: 0 };
      }),
      rename: api('rename', (from: string, to: string) => {
        if (lstatSync(from).isSymbolicLink() || lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error('refused link');
        }
        renameSync(from, to);
        versions.delete(from);
        versions.delete(to);
        onRename();
        return null;
      }),
    },
  };
  const events: string[] = [];
  let step!: Hook;
  const observers = new Map<string, Observer>();
  registerPlugin((name: string, hook: Hook & Observer) => {
    events.push(name);
    if (name === 'turn.step') step = hook;
    else observers.set(name, hook);
  }, () => arrival());

  let reply: unknown;
  function fire(name: string, fields: object, answer: Promise<unknown> = Promise.resolve({}), signal?: AbortSignal) {
    const event = new Proxy(Object.freeze(fields), {
      get(target, field, receiver) {
        call(String(field));
        return Reflect.get(target, field, receiver);
      },
    });
    passed = false;
    const received: unknown[] = [];
    const next = (original: unknown) => {
      received.push(original === event);
      return answer;
    };
    const result = observers.get(name)?.(engine, event, Object.assign(next, { signal }));
    passed = true;
    if (name === 'classic.PermissionRequest') reply = result;
    return { received, unchanged: result === answer };
  }
  const state = (status = 'waiting', waitingFor = 'permission prompt') =>
    fire('session.state', { status, waitingFor: status === 'waiting' ? waitingFor : undefined });
  const permission = (fields = {}, answer: Promise<unknown> = Promise.resolve({}), signal?: AbortSignal) => {
    const hook = { spent: 0, stop: new AbortController() };
    const fired = fire('classic.PermissionRequest', {
      session_id: sessionId, transcript_path: transcript, prompt_id: 'prompt-1', tool_name: 'Bash', tool_input: { command: 'ls' }, ...fields,
    }, answer, AbortSignal.any([hook.stop.signal, ...(signal ? [signal] : [])]));
    held.add(hook);
    open++;
    void answer.catch(() => {}).then(() => { open--; });
    void Promise.resolve(reply).catch(() => {}).then(() => { held.delete(hook); });
    return fired;
  };
  let submitted = false;
  function submit(fields = {}) {
    submitted = true;
    fire('classic.UserPromptSubmit', { session_id: sessionId, transcript_path: transcript, cwd: '/work', ...fields });
  }

  let end = async () => {};
  let abort = () => {};
  // Feeding pieces leaves the stream open so the clock can advance during a step.
  async function run(pieces: Piece[], agentId?: string, exit?: 'break' | 'throw' | 'end') {
    await end();
    if (!submitted && !agentId) {
      submit();
      await setImmediate(); // Complete the preceding hook before measuring turn.step dispatch.
    }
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
        await afterYield(output.length - 1);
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
    if (!open) for (const hook of held) if ((hook.spent += ms) > 10_000) hook.stop.abort();
    now += ms;
    while (timers.length && timers[0]!.at <= now) timers.shift()!.run();
    for (const child of children) if (child.until <= now) child.exit(0);
    await setImmediate();
  }
  return { fire, dir, file, ask, detach, withdraw, read, calls, early, events, requests, run, advance, timers, children, faults,
    setUsage: (value?: number) => { percentage = value; },
    permission, submit, state, engine, reply: () => reply, now: () => now,
    switchSession(id: string, path: string) {
      sessionId = id;
      transcript = path;
      submitted = false;
    },
    setClock(fn: () => number) { arrival = fn; engine.clock.now = async () => fn(); },
    start: (cwd: string, interactive: boolean) => fire('session.start', {
      cwd, isInteractive: interactive, surface: interactive ? 'terminal' : null,
    }),
    end: () => end(), abort: () => abort(), afterRename(fn: () => void) { onRename = fn; },
    beforePiece(fn: typeof beforePiece) { beforePiece = fn; },
    afterYield(fn: typeof afterYield) { afterYield = fn; },
    beforeList(fn: () => void) { beforeList = fn; }, afterWrite(fn: typeof onWrite) { onWrite = fn; } };
}
