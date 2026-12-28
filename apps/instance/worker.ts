import { once } from 'node:events';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { connect } from 'node:net';
import { probePath } from './relay.ts';

export interface WorkerService {
  handler: RequestListener;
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
  let checking: Promise<boolean> | undefined;
  const limits = { requestTimeout: 30_000, headersTimeout: 10_000 };
  const server = createServer(limits, async (req, res) => {
    try {
      if (closing) return res.writeHead(503).end();
      if (req.url !== probePath) return await service.handler(req, res);
      if (req.method !== 'HEAD') return res.writeHead(404).end();
      checking ??= service.ready().finally(() => { checking = undefined; });
      res.writeHead(await checking ? 204 : 503).end();
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(503, { Connection: 'close' }).end();
    }
  });
  async function shutdown() {
    process.off('SIGTERM', terminate);
    try {
      service.stop();
    } finally {
      const timer = setTimeout(() => server.closeAllConnections(), drainMs).unref();
      await new Promise<void>(resolve => server.close(() => resolve()));
      clearTimeout(timer);
      await service.close();
    }
  }
  const close = () => closing ??= shutdown();
  function terminate() {
    void close().catch(() => { process.exitCode = 1; });
  }
  try {
    await clearStale(socketPath);
    await once(server.listen(socketPath), 'listening');
    await chmod(socketPath, 0o660);
    process.once('SIGTERM', terminate);
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
