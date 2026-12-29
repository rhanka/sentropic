import { once } from 'node:events';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';
import { afterEach, expect, it, vi } from 'vitest';
import { readCertificateEnd } from '../src/domains/certificate.js';
import { selfSigned } from './fixtures/domains/certificate.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) if (server.listening) await new Promise(done => server.close(done));
});
async function listen(server: Server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { host: '127.0.0.1', port: (server.address() as AddressInfo).port };
}
const serve = (options: { cert: string; key: string }) =>
  listen(createTlsServer(options).on('tlsClientError', () => {}).on('secureConnection', socket => socket.on('error', () => {})));

it('gives the end of a trusted certificate of the domain', async () => {
  const until = new Date('2099-01-02T03:04:05Z');
  const own = selfSigned('www.example.test', until);
  expect(await readCertificateEnd('www.example.test', { ...await serve(own), ca: own.cert })).toBe(until.toISOString());
});

it('gives null for a certificate that a browser refuses', async () => {
  const own = selfSigned('www.example.test');
  const old = selfSigned('www.example.test', new Date(Date.now() - 1000));
  expect(await readCertificateEnd('www.example.test', await serve(own))).toBeNull();
  expect(await readCertificateEnd('docs.example.test', { ...await serve(own), ca: own.cert })).toBeNull();
  expect(await readCertificateEnd('www.example.test', { ...await serve(old), ca: old.cert })).toBeNull();
});

it.each([{}, { valid_to: '' }, { valid_to: 'soon' }])('gives null for the unreadable certificate %j', async certificate => {
  const own = selfSigned('www.example.test');
  const entry = await serve(own);
  // Node reads the certificate with its chain to check the name: only our own reading is replaced.
  const real = TLSSocket.prototype.getPeerCertificate;
  const read = vi.spyOn(TLSSocket.prototype, 'getPeerCertificate').mockImplementation(function (this: TLSSocket, chain?: boolean) {
    return (chain ? real.call(this, true) : certificate) as never;
  });
  try {
    expect(await readCertificateEnd('www.example.test', { ...entry, ca: own.cert })).toBeNull();
    expect(read).toHaveBeenCalledWith();
  } finally {
    read.mockRestore();
  }
});

it('fails when the entry point does not answer or closes the connection', async () => {
  const closing = await listen(createServer(socket => socket.destroy()));
  await expect(readCertificateEnd('www.example.test', closing)).rejects.toThrow('not available');
  const gone = await listen(createServer());
  await new Promise(done => servers.pop()!.close(done));
  await expect(readCertificateEnd('www.example.test', gone)).rejects.toThrow('not available');
});
