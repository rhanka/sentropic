import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import type { TestContext } from 'node:test';
import { freePort } from './host.ts';

const message = (type: string, body: Buffer) => {
  const size = Buffer.alloc(4);
  size.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), size, body]);
};
const int = (bytes: 2 | 4, value: number) => { const out = Buffer.alloc(bytes); out.writeIntBE(value, 0, bytes); return out; };
const idle = message('Z', Buffer.from('I'));
/** One row holding `1`: what Pages needs to read that its import is complete. */
const oneRow = Buffer.concat([
  message('1', Buffer.alloc(0)), message('2', Buffer.alloc(0)),
  message('T', Buffer.concat([int(2, 1), Buffer.from('ok\0'), int(4, 0), int(2, 0), int(4, 23), int(2, 4), int(4, -1), int(2, 0)])),
  message('D', Buffer.concat([int(2, 1), int(4, 1), Buffer.from('1')])),
  message('C', Buffer.from('SELECT 1\0')), idle,
]);

/** Simple queries belong to the comments, which this database refuses: Pages must serve without them. */
const refused = Buffer.concat([message('E', Buffer.from('SERROR\0C0A000\0Mnot here\0\0')), idle]);

/** The smallest PostgreSQL that Pages accepts as ready. It can go away and come back. */
export async function startDatabase(t: TestContext) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let started = false;
    socket.on('error', () => undefined);
    socket.on('close', () => { sockets.delete(socket); });
    socket.on('data', (data) => {
      if (!started) { started = true; socket.write(Buffer.concat([message('R', int(4, 0)), idle])); return; }
      // 'Q' is a simple query. The others end with a Sync message: 'S' and its fixed length.
      if (data[0] === 0x51) socket.write(refused);
      else if (data.subarray(-5).equals(Buffer.from([0x53, 0, 0, 0, 4]))) socket.write(oneRow);
    });
  });
  const port = await freePort();
  const up = async () => { server.listen(port, '127.0.0.1'); await once(server, 'listening'); };
  const down = async () => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  };
  await up();
  t.after(() => server.listening ? down() : undefined);
  return { url: `postgres://pages:database-secret@127.0.0.1:${port}/remote`, up, down };
}

/** The production shape of the settings (`PAGES_ARTIFACTS=on`), with invented values. */
export const pagesSettings = (databaseUrl: string): Record<string, string> => ({
  PUBLIC_URL: 'https://pages.sent-tech.ca', PAGES_RAW_BASE: 'pages.sent-tech.ca', OIDC_ISSUER: 'https://auth.sent-tech.ca',
  OIDC_CLIENT_ID: 'pages', SESSION_TTL_HOURS: '168', S3_PREFIX: 'prod', PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
  PAGES_MAX_PAGES_PER_USER: '200', ADMIN_EMAILS: 'admin-secret@example.test',
  SESSION_ENCRYPTION_KEY: 'a1'.repeat(32), READER_TICKET_HMAC_KEY: 'b2'.repeat(32), COMMENTS_CURSOR_KEY: 'c3'.repeat(32),
  PAGES_V0_IMPORT_DIGEST: 'd4'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: '00000000-0000-4000-8000-000000000001',
  PAGES_V1_S3_ENDPOINT: 'http://127.0.0.1:1', PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
  PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer-access-secret', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-key-secret',
  PAGES_V1_S3_READER_ACCESS_KEY: 'reader-access-secret', PAGES_V1_S3_READER_SECRET_KEY: 'reader-key-secret',
  DATABASE_URL: databaseUrl, PAGES_SESSION_DATABASE_URL: databaseUrl,
});
export const pagesSecrets = /database-secret|admin-secret|(?:a1){8}|(?:b2){8}|(?:c3){8}|(?:d4){8}|(?:access|key)-secret/u;
