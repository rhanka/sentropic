import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'node:net';

export interface FollowTestServer {
  readonly origin: string;
  readonly certPath: string;
  readonly requests: Array<{ readonly method: string; readonly url: string; readonly headers: IncomingMessage['headers'] }>;
  close(): Promise<void>;
}

/** A local HTTPS server with an invented certificate, generated here and never committed. */
export async function startPagesFollowServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<FollowTestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'pages-follow-tls-'));
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:true', '-addext', 'keyUsage=critical,digitalSignature,keyCertSign',
    '-keyout', keyPath, '-out', certPath], { encoding: 'utf8' });
  if (generated.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`openssl certificate generation failed: ${generated.stderr ?? generated.error?.message ?? 'unknown error'}`);
  }
  const requests: FollowTestServer['requests'] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer({ cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8') },
    (request, response) => {
      requests.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers });
      request.on('error', () => {});
      response.on('error', () => {});
      handler(request, response);
    });
  server.on('secureConnection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('pages follow test server has no port');
  return {
    origin: `https://127.0.0.1:${address.port}`,
    certPath,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

let transformTypes: boolean | undefined;
/** Node reads `NODE_EXTRA_CA_CERTS` only at startup, so real questions run in a child; probe the transform flag once. */
export function childNodeArgs(): string[] {
  transformTypes ??= spawnSync(process.execPath,
    ['--experimental-transform-types', '--input-type=module', '-e', 'enum Probe { A }'], { encoding: 'utf8' }).status === 0;
  return transformTypes ? ['--experimental-transform-types'] : [];
}
