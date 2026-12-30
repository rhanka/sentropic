import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

// Minimal X.509 writer: the test containers have no openssl program.
const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (...bytes: number[]) => der(0x06, Buffer.from(bytes));
const yes = der(0x01, Buffer.from([0xff]));
const utcTime = (ms: number) => der(0x17, Buffer.from(`${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));

/** A fresh self-signed authority for 127.0.0.1, valid for one hour. */
function selfSigned(): { readonly cert: string; readonly key: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const algorithm = seq(oid(43, 101, 112));
  const name = seq(der(0x31, seq(oid(85, 4, 3), der(0x0c, Buffer.from('127.0.0.1')))));
  const signed = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), algorithm, name,
    seq(utcTime(Date.now() - 60_000), utcTime(Date.now() + 3_600_000)), name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(
      seq(oid(85, 29, 19), yes, der(0x04, seq(yes))),
      seq(oid(85, 29, 17), der(0x04, seq(der(0x87, Buffer.from([127, 0, 0, 1])))))
    ))
  );
  const bytes = seq(signed, algorithm, der(0x03, Buffer.from([0]), sign(null, signed, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${bytes.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  };
}

/** A local HTTPS server with an invented certificate, generated here and never committed. */
export async function startPagesFollowServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<FollowTestServer> {
  const { cert, key } = selfSigned();
  const dir = mkdtempSync(join(tmpdir(), 'pages-follow-tls-'));
  const certPath = join(dir, 'cert.pem');
  writeFileSync(certPath, cert);
  const requests: FollowTestServer['requests'] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer({ cert, key },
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
