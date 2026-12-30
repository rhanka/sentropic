import { request, type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders } from 'node:http';
import { connect, Socket } from 'node:net';
import { noteRead } from './read-log.ts';

export const probePath = '/.instance/worker-ready';
const hop = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

// The version a worker served: for the access log alone, never for a visitor or from one.
const releaseHeader = 'x-pages-read-release';

type WriteDone = (error?: Error | null) => void;

// A worker can close with a complete reply still unread in the Unix socket.
// Passing a late EPIPE to Writable destroys both sides before HTTP can parse it.
class UploadSocket extends Socket {
  private readonly stopUpload: () => void;

  constructor(highWaterMark: number, stopUpload: () => void) {
    const options = { highWaterMark, allowHalfOpen: false };
    super(options);
    this.stopUpload = stopUpload;
  }

  private afterWrite(done: WriteDone) {
    return (error?: NodeJS.ErrnoException | null) => {
      if (error?.code !== 'EPIPE') return done(error);
      this.stopUpload();
      done();
    };
  }

  override _write(chunk: string | Uint8Array, encoding: BufferEncoding, done: WriteDone) {
    super._write(chunk, encoding, this.afterWrite(done));
  }

  override _writev(chunks: { chunk: string | Uint8Array; encoding: BufferEncoding }[], done: WriteDone) {
    super._writev!(chunks, this.afterWrite(done));
  }
}

function headers(message: IncomingMessage, inbound: boolean) {
  const skip = new Set([...hop, releaseHeader]);
  for (const token of message.headers.connection?.split(',') ?? []) skip.add(token.trim().toLowerCase());
  const raw = message.rawHeaders;
  const result: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i].toLowerCase();
    if (inbound && /^(?:forwarded|x-forwarded(?:-.*)?|x-real-ip|expect)$/.test(key)) continue;
    if (!skip.has(key)) result.push(raw[i], raw[i + 1]);
  }
  return result;
}

export function createRelay({ socketPath, connections, bufferKiB }: {
  socketPath: string; connections: number; bufferKiB: number;
}) {
  if (!Number.isInteger(connections) || connections < 1 || connections > 96 ||
      !Number.isInteger(bufferKiB) || bufferKiB < 1 || bufferKiB > 64) throw Error('invalid relay limits');
  const highWaterMark = bufferKiB * 1024;
  const active = new Set<() => void>();
  let closed = false, healthy = false;
  let probe: ReturnType<typeof request> | undefined;
  function poll() {
    if (closed || probe) return;
    probe = request({ socketPath, path: probePath, method: 'HEAD', agent: false }, response => {
      healthy = response.statusCode === 204;
      response.resume();
    });
    const current = probe;
    const deadline = setTimeout(() => current.destroy(), 1000).unref();
    current.on('error', () => { healthy = false; });
    current.once('close', () => { clearTimeout(deadline); probe = undefined; });
    current.end();
  }
  const timer = setInterval(poll, 1000).unref();
  poll();

  async function handler(req: IncomingMessage, res: ServerResponse) {
    const refuse = (code: number) => { res.writeHead(code, { Connection: 'close' }).end(); };
    if (closed || active.size >= connections) return refuse(503);
    if (req.url === probePath) return refuse(404);
    const encoding = req.headers['transfer-encoding'];
    if (req.headersDistinct.host?.length !== 1 ||
        /(?:^|,)\s*(host|content-length|transfer-encoding)\s*(?:,|$)/i.test(req.headers.connection ?? '') ||
        (encoding !== undefined && (encoding.toLowerCase() !== 'chunked' || req.headers['content-length'] !== undefined)))
      return refuse(400);

    await new Promise<void>(resolve => {
      const raw = headers(req, true);
      if (encoding) raw.push('Transfer-Encoding', 'chunked');
      const upload = !!encoding || Number(req.headers['content-length']) > 0;
      const options = { path: socketPath, highWaterMark };
      let out: ReturnType<typeof request>;
      const stopUpload = () => {
        req.unpipe(out);
        // The upload may never finish. Read the reply unless it is already streaming.
        if (!res.headersSent) out.socket?.resume();
      };
      try {
        // Node accepts raw pairs but older RequestOptions types only declare a map.
        out = request({
          socketPath, createConnection: () => upload
            ? new UploadSocket(highWaterMark, stopUpload).connect(socketPath)
            : connect(options),
          method: req.method, path: req.url, headers: raw as unknown as OutgoingHttpHeaders
        });
      } catch { refuse(400); return resolve(); }
      const cancel = () => {
        req.unpipe(out);
        out.destroy();
        if (!res.writableFinished) res.destroy();
      };
      active.add(cancel);
      res.once('close', () => {
        cancel();
        active.delete(cancel);
        resolve();
      });
      req.once('aborted', cancel);
      res.on('error', cancel);
      out.setTimeout(30_000, () => out.destroy());
      out.on('error', () => {
        if (!res.headersSent && !res.destroyed) refuse(503);
      });
      out.on('response', response => {
        response.on('error', cancel);
        if (res.destroyed) return response.destroy();
        // Second wall (DESIGN section 5): the present door never carries a private-files yes.
        if ('x-accel-redirect' in response.headers ||
            Object.keys(response.headers).some(name => name.startsWith('x-object'))) {
          response.off('error', cancel);
          req.unpipe(out);
          response.destroy();
          refuse(503);
          out.destroy();
          return;
        }
        const raw = headers(response, false);
        // Allow an early refusal to reach the client before tearing down the upload.
        if (!out.writableFinished) {
          req.unpipe(out);
          raw.push('Connection', 'close');
        }
        res.writeHead(response.statusCode!, response.statusMessage, raw);
        const release = response.headersDistinct[releaseHeader];
        noteRead(res, {
          release: release?.length === 1 && [200, 206].includes(response.statusCode!) ? release[0] : undefined,
          html: /^text\/html/i.test(response.headers['content-type'] ?? '')
        });
        response.pipe(res);
        // After pipe: the same chunks at the same pace, counted once handed over.
        response.on('data', (chunk: Buffer) => noteRead(res, { bytes: chunk.length }));
      });
      // A bodiless request takes one write: a fast worker can close before a second one, even empty.
      if (!upload) out.end();
      else {
        out.flushHeaders();
        req.pipe(out);
      }
    });
  }

  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    probe?.destroy();
  }
  return {
    handler, ready: () => !closed && healthy,
    stop,
    async close() {
      stop();
      for (const cancel of active) cancel();
    }
  };
}
