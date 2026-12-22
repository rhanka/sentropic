import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { decodeLocalCall, encodeLocalRefusal, encodeLocalResult, isLocalCode, LocalFrameError, LocalFrameReader,
  type LocalCallV1 } from './frame.js';
import { assertPrivateSocket, assertSocketPathLength, ensurePrivateDirectory, LocalPathError } from './paths.js';

/** The only error whose code reaches the caller. Any other error becomes `internal-error`. */
export class LocalRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'LocalRefusal';
  }
}

export interface LocalServerOptions {
  readonly socketPath: string;
  readonly uid: number;
  /** The call may hold a token: it must never be logged. */
  readonly handle: (call: LocalCallV1) => unknown;
  /** Time to receive the whole call, 2 s by default. */
  readonly readTimeoutMs?: number;
  /** Time to answer it, 10 s by default. */
  readonly callTimeoutMs?: number;
  /** Calls handled at the same time, 64 by default. A call whose caller left still counts. */
  readonly maxPendingCalls?: number;
  /** Time that `close` gives to the calls in progress, 8 s by default. */
  readonly drainTimeoutMs?: number;
}

export interface LocalServer {
  /** Calls accepted and not ended yet, also those whose caller left. */
  pending(): number;
  /** Removes the socket, then waits for the calls in progress, also those whose caller left. */
  close(): Promise<void>;
}

const MAX_CONNECTIONS = 64;
const MAX_PENDING_CALLS = 64;
/** Less than the 9 s that a module has to close. */
const DRAIN_TIMEOUT_MS = 8_000;

function isAnswering(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection({ path });
    const settle = (answering: boolean): void => { clearTimeout(timer); probe.destroy(); resolve(answering); };
    const timer = setTimeout(() => settle(true), 1_000);
    probe.once('connect', () => settle(true));
    // Only a refused connection proves that no process listens any more.
    probe.once('error', (error: NodeJS.ErrnoException) => settle(error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT'));
  });
}

async function removeDeadSocket(path: string, uid: number): Promise<void> {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket() || stat.uid !== uid) throw new LocalPathError('local-path-unsafe', path);
  if (await isAnswering(path)) throw new LocalRefusal('local-socket-in-use');
  unlinkSync(path);
}

function refusalCode(error: unknown): string {
  if (error instanceof LocalFrameError) return error.code;
  return error instanceof LocalRefusal && isLocalCode(error.code) ? error.code : 'internal-error';
}

function answer(socket: Socket, options: LocalServerOptions, pending: Set<Promise<unknown>>): void {
  const reader = new LocalFrameReader();
  let answered = false;
  const reply = (frame: Buffer): void => {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    // What still arrives is dropped unread, for a short time: the caller can then read its answer.
    socket.end(frame);
    timer = setTimeout(() => socket.destroy(), 1_000);
  };
  const refuse = (error: unknown): void => reply(encodeLocalRefusal(refusalCode(error)));
  let timer = setTimeout(() => refuse(new LocalRefusal('local-read-timeout')), options.readTimeoutMs ?? 2_000);
  let received = false;
  socket.on('error', () => socket.destroy());
  socket.on('close', () => { answered = true; clearTimeout(timer); });
  // A peer that closes its side before a whole call will never send it.
  socket.on('end', () => { if (!received) refuse(new LocalFrameError('local-frame-invalid')); });
  socket.on('data', (chunk: Buffer) => {
    if (answered || received) return;
    let call: LocalCallV1;
    try {
      const line = reader.push(chunk);
      if (!line) return;
      call = decodeLocalCall(line);
    } catch (error) {
      refuse(error);
      return;
    }
    received = true;
    if (pending.size >= (options.maxPendingCalls ?? MAX_PENDING_CALLS)) {
      refuse(new LocalRefusal('local-busy'));
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => refuse(new LocalRefusal('local-call-expired')), options.callTimeoutMs ?? 10_000);
    // The caller may leave: its call goes on, once, and is counted until it ends.
    const handled = (async () => options.handle(call))().then(encodeLocalResult).then(reply).catch(refuse)
      .finally(() => pending.delete(handled));
    pending.add(handled);
  });
}

/** Serves one Unix socket. There is no network listener: only a path is ever passed to `listen`. */
export async function listenLocal(options: LocalServerOptions): Promise<LocalServer> {
  const { socketPath, uid } = options;
  assertSocketPathLength(socketPath);
  ensurePrivateDirectory(dirname(socketPath), uid);
  await removeDeadSocket(socketPath, uid);
  const open = new Set<Socket>();
  const pending = new Set<Promise<unknown>>();
  // A caller may close its side after the call and still wait for the answer.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    try {
      // A folder or a socket that was opened to others after the start closes the service to everyone.
      assertPrivateSocket(socketPath, uid);
    } catch {
      socket.destroy();
      return;
    }
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    answer(socket, options, pending);
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: socketPath }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const close = async (): Promise<void> => {
    const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS); });
    const drained = (async () => {
      await closed;
      await Promise.all(pending);
    })();
    await Promise.race([drained, limit]);
    clearTimeout(timer);
    for (const socket of open) socket.destroy();
    await closed;
  };
  try {
    // The 0700 folder already closes the short time before this call.
    chmodSync(socketPath, 0o600);
    assertPrivateSocket(socketPath, uid);
  } catch (error) {
    await close();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return { pending: () => pending.size, close: () => closing ??= close() };
}
