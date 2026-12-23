import { createConnection } from 'node:net';
import { decodeLocalReply, encodeLocalCall, LocalFrameError, LocalFrameReader, type LocalCallV1 } from './frame.js';
import { assertPrivateSocket, LocalPathError, localServicePaths } from './paths.js';

export type CallLocal = (socket: 'memory' | 'control',
  call: Omit<LocalCallV1, 'schemaVersion'>, options: { readonly timeoutMs: number }) => Promise<unknown>;

/**
 * Codes made by the client. A refusal by the service carries the service's own code.
 * Only `local-socket-missing` and `local-socket-refused` mean "not there yet": a retry can help.
 */
export type LocalClientCode =
  | 'local-socket-missing' | 'local-socket-refused' | 'local-socket-unsafe'
  | 'local-call-timeout' | 'local-call-too-large' | 'local-call-failed' | 'local-reply-invalid';

export class LocalCallError extends Error {
  /** `refused` is true when the service answered and said no. */
  constructor(readonly code: LocalClientCode | (string & {}), readonly refused = false) {
    super(code);
    this.name = 'LocalCallError';
  }
}

function connectionCode(error: NodeJS.ErrnoException): LocalClientCode {
  if (error.code === 'ENOENT') return 'local-socket-missing';
  return error.code === 'ECONNREFUSED' ? 'local-socket-refused' : 'local-call-failed';
}

/** One call on one connection. The socket is checked before the token leaves this process. */
export async function callLocalSocket(path: string, uid: number,
  call: Omit<LocalCallV1, 'schemaVersion'>, options: { readonly timeoutMs: number }): Promise<unknown> {
  let frame: Buffer;
  try {
    assertPrivateSocket(path, uid);
    frame = encodeLocalCall(call);
  } catch (error) {
    if (error instanceof LocalPathError) {
      throw new LocalCallError(error.code === 'local-path-missing' ? 'local-socket-missing' : 'local-socket-unsafe');
    }
    throw new LocalCallError(error instanceof LocalFrameError ? 'local-call-too-large' : 'local-call-failed');
  }
  const line = await new Promise<Buffer>((resolve, reject) => {
    const reader = new LocalFrameReader();
    const socket = createConnection({ path });
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      socket.destroy();
      settle();
    };
    const fail = (code: LocalClientCode): void => finish(() => reject(new LocalCallError(code)));
    const timer = setTimeout(() => fail('local-call-timeout'), options.timeoutMs);
    socket.on('error', (error) => fail(connectionCode(error)));
    socket.on('close', () => fail('local-call-failed'));
    socket.on('connect', () => socket.write(frame));
    socket.on('data', (chunk) => {
      try {
        const complete = reader.push(chunk);
        if (complete) finish(() => resolve(complete));
      } catch {
        fail('local-reply-invalid');
      }
    });
  });
  let reply;
  try {
    reply = decodeLocalReply(line);
  } catch {
    throw new LocalCallError('local-reply-invalid');
  }
  if (!reply.ok) throw new LocalCallError(reply.code, true);
  return reply.result;
}

/** Calls the local service of the current user. Never retries: the caller knows its own budget. */
export const callLocal: CallLocal = async (socket, call, options) => {
  const uid = process.getuid?.();
  if (uid === undefined) throw new LocalCallError('local-socket-missing');
  const paths = localServicePaths(process.env, uid);
  return callLocalSocket(socket === 'memory' ? paths.memorySocket : paths.controlSocket, uid, call, options);
};
