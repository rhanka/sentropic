import { once } from 'node:events';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { dirname } from 'node:path';
import { connect } from 'node:net';
import { probePath } from './relay.ts';
import { onSigterm } from './shutdown.ts';

export interface WorkerService {
  handler: RequestListener;
  /** The private-files door (`files.sock` beside `http.sock`); absent, no second socket is opened. */
  files?: RequestListener;
  ready(): Promise<boolean>;
  stop(): void;
  close(): Promise<void>;
}

// The slot directory is private to the host and one worker UID.
async function clearStale(path: string) {
  if (!path.startsWith('/') || path.includes('\0') || Buffer.byteLength(path) > 107)
    throw Error('invalid worker socket path');
  const before = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!before) return;
  if (!before.isSocket() || before.uid !== process.getuid!()) throw Error('foreign worker path');
  const socket = connect(path);
  socket.setTimeout(1000, () => socket.destroy(Error('worker socket busy')));
  try {
    await once(socket, 'connect');
    throw Error('worker already listening');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
  } finally {
    socket.destroy();
  }
  const after = await lstat(path);
  if (before.dev !== after.dev || before.ino !== after.ino) throw Error('worker socket changed');
  await unlink(path);
}

export async function serveWorker({ socketPath, service, drainMs = 5000 }: {
  socketPath: string; service: WorkerService; drainMs?: number;
}) {
  let closing: Promise<void> | undefined;
  let unregister: (() => void) | undefined;
  let checking: Promise<boolean> | undefined;
  const limits = { requestTimeout: 30_000, headersTimeout: 10_000 };
  const filesPath = service.files ? dirname(socketPath) + '/files.sock' : undefined;
  function listener(handler: RequestListener, probe: boolean) {
    return async (req: Parameters<RequestListener>[0], res: Parameters<RequestListener>[1]) => {
      try {
        if (closing) return res.writeHead(503).end();
        // Only the present door answers the probe; at the files door it is an ordinary address.
        if (!probe || req.url !== probePath) return await handler(req, res);
        if (req.method !== 'HEAD') return res.writeHead(404).end();
        checking ??= service.ready().finally(() => { checking = undefined; });
        res.writeHead(await checking ? 204 : 503).end();
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(503, { Connection: 'close' }).end();
      }
    };
  }
  const server = createServer(limits, listener(service.handler, true));
  const filesServer = service.files ? createServer(limits, listener(service.files, false)) : undefined;
  const closeServer = (one: Server) => new Promise<void>(resolve => one.close(() => resolve()));
  async function shutdown() {
    unregister?.();
    try {
      service.stop();
    } finally {
      const timer = setTimeout(() => {
        server.closeAllConnections();
        filesServer?.closeAllConnections();
      }, drainMs).unref();
      await Promise.all([closeServer(server), ...(filesServer ? [closeServer(filesServer)] : [])]);
      clearTimeout(timer);
      await service.close();
    }
  }
  const close = () => closing ??= shutdown();
  try {
    await clearStale(socketPath);
    if (filesPath) await clearStale(filesPath);
    await once(server.listen(socketPath), 'listening');
    await chmod(socketPath, 0o660);
    if (filesPath && filesServer) {
      await once(filesServer.listen(filesPath), 'listening');
      await chmod(filesPath, 0o660);
    }
    unregister = onSigterm(close, drainMs + 5000);
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
