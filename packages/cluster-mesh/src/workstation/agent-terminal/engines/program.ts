import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import { frames } from './bridge.js';
import { children } from './children.js';
import type { Turn } from './turn.js';

export function lifetime(turn: Turn) {
  turn.signal.throwIfAborted();
  const controller = new AbortController();
  const fail = (error: Error) => controller.abort(error);
  const stop = () => fail(new Error('Stopped by the owner.'));
  turn.signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => fail(new Error('The program timed out.')), turn.timeoutMs);
  return { signal: controller.signal, fail, close() {
    clearTimeout(timer);
    turn.signal.removeEventListener('abort', stop);
    stop();
  } };
}

interface ProgramIO {
  file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  start(input: Writable, pid?: number): void;
  read(frame: unknown): void;
  revoke(): void;
  interrupt?(): void;
  unavailable?: string;
  finish(): string;
}

/** Stdio belongs to this turn only. Never surface stderr, which can contain account details. */
export async function exchange({ signal, fail }: ReturnType<typeof lifetime>, io: ProgramIO) {
  signal.throwIfAborted();
  const child = spawn(io.file, io.args, { cwd: io.cwd, env: io.env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const group = children(child.pid);
  let kill: NodeJS.Timeout | undefined, term: NodeJS.Timeout | undefined, received = false;
  const terminate = () => {
    io.revoke();
    if (io.interrupt && child.stdin.writable) {
      io.interrupt();
      child.stdin.end();
      term = setTimeout(group.terminate, 100);
    } else {
      child.stdin.destroy();
      group.terminate();
    }
    child.stdout.destroy();
    kill = setTimeout(group.kill, 250);
  };
  signal.addEventListener('abort', terminate, { once: true });
  const closed = new Promise<number | null>(resolve => {
    child.once('error', () => fail(new Error(io.unavailable ?? 'Could not start the program.')));
    child.once('exit', () => {
      io.revoke();
      // A descendant can hold stdout open after its parent has gone.
      group.kill();
    });
    child.once('close', resolve);
  });
  frames(child.stdout, event => {
    received = true;
    if (!signal.aborted) try { io.read(event); } catch (error) { fail(error as Error); }
  }, fail);
  child.stdin.on('error', () => fail(new Error(!received && io.unavailable ? io.unavailable : 'The program closed its input.')));
  try { io.start(child.stdin, child.pid); } catch (error) { fail(error as Error); }
  const code = await closed;
  clearTimeout(term);
  clearTimeout(kill);
  signal.removeEventListener('abort', terminate);
  await group.settle();
  signal.throwIfAborted();
  if (!received && io.unavailable) throw new Error(io.unavailable);
  if (code !== 0) throw new Error(`The program exited ${code === null ? 'on a signal' : 'with code ' + code}.`);
  return io.finish();
}
