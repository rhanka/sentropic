import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { TestContext } from 'node:test';
import { createFakeS3Fetch, FakeS3Store } from './s3.ts';

export async function startStorage(t: TestContext, store = new FakeS3Store(),
  keys = { bucket: 'pages', writerKey: 'writer', readerKey: 'reader' }, browserOrigin?: string, port = 0) {
  const tls = browserOrigin && await (await import('selfsigned')).default.generate([{ name: 'commonName', value: '127.0.0.1' }], {
    keySize: 2048,
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }],
  });
  const serve: RequestListener = async (req, res) => {
    try {
      const url = new URL(endpoint + req.url);
      if (browserOrigin && req.headers.origin === browserOrigin) {
        res.setHeader('Access-Control-Allow-Origin', browserOrigin);
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'PUT');
          res.setHeader('Access-Control-Allow-Headers', 'content-type');
          res.writeHead(204).end();
          return;
        }
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (browserOrigin && req.method === 'PUT' && url.searchParams.has('X-Amz-Signature')) {
        const prefix = '/' + keys.bucket + '/artifacts/pages-preprod/staging/';
        const contentType = req.headers['content-type'];
        if (req.headers.origin !== browserOrigin || !url.pathname.startsWith(prefix) ||
            url.searchParams.get('X-Amz-Credential')?.split('/')[0] !== keys.writerKey ||
            url.searchParams.get('X-Amz-SignedHeaders') !== 'content-length;host' ||
            !contentType || req.headers['content-length'] !== String(bytes.length)) {
          res.writeHead(403).end();
          return;
        }
        await store.put(url.pathname.slice(keys.bucket.length + 2), { contentType, bytes });
        res.writeHead(200).end();
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const reply = await fetchS3(url, { method: req.method, headers, body: bytes });
      const output = Object.fromEntries(reply.headers);
      if (reply.status === 404) output['content-type'] = 'application/xml';
      res.writeHead(reply.status, output).end(reply.status === 404
        ? '<Error><Code>NoSuchKey</Code></Error>' : Buffer.from(await reply.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  };
  const server = (tls ? createHttpsServer({ key: tls.private, cert: tls.cert }, serve) : createServer(serve)).listen(port, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing storage address');
  const endpoint = (tls ? 'https' : 'http') + '://127.0.0.1:' + address.port;
  const fetchS3 = createFakeS3Fetch(store, { endpoint, ...keys });
  return { endpoint, store, requests: fetchS3.requests, certificate: tls ? tls.cert : undefined };
}
