import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { lstat, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ControlServer } from './control-server.js';
import { closeNodeServer } from './http-server.js';

/** The private socket and its rotating authenticator share the protected parent. */
export const startControlSocket = async (path: string, control: ControlServer, token: string, onRequest = (_delta: number) => {}): Promise<() => Promise<void>> => {
  const parent = await lstat(dirname(path));
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o7777) !== 0o700) {
    throw new Error('Private gateway control directory required');
  }
  const auth = `${path}.auth`;
  async function checkExisting(name: string, accepts: (info: Awaited<ReturnType<typeof lstat>>) => boolean) {
    const info = await lstat(name).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && (!accepts(info) || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600)) {
      throw new Error('Private gateway control files required');
    }
  }
  await checkExisting(path, (info) => info.isSocket());
  await checkExisting(auth, (info) => info.isFile());
  const temporary = `${auth}.${randomUUID()}.tmp`;
  await writeFile(temporary, token, { mode: 0o600, flag: 'wx' });
  try { await rename(temporary, auth); }
  finally { await unlink(temporary).catch(() => undefined); }
  const server: Server = createServer(async (req, res) => {
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
    };
    if (req.method !== 'POST' || req.url !== '/control') { send(404, { ok: false, code: 'CONTROL-UNKNOWN-OP' }); return; }
    onRequest(1);
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of req as unknown as AsyncIterable<Buffer>) {
        const bytes = Buffer.from(chunk); size += bytes.length;
        if (size > 65_536) { send(413, { ok: false, code: 'CONTROL-BAD-BODY' }); return; }
        chunks.push(bytes);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { op: string; args: unknown; token: string };
      const result = await control.invoke(body.op, body.args, body.token);
      send(200, { ok: true, result });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'CONTROL-BAD-BODY';
      send(code === 'CONTROL-UNAUTHENTICATED' ? 401 : 400, { ok: false, code });
    } finally { onRequest(-1); }
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  try {
    await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      const mask = process.umask(0o177);
      try { server.listen(path, () => { server.removeListener('error', reject); resolve(); }); }
      finally { process.umask(mask); }
    });
  } catch (error) {
    if (server.listening) await closeNodeServer(server);
    await unlink(`${path}.auth`).catch(() => undefined);
    throw error;
  }
  return async () => {
    await closeNodeServer(server);
    await unlink(path).catch(() => undefined);
    await unlink(`${path}.auth`).catch(() => undefined);
  };
};
