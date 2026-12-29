// Two bench personalities over one TLS endpoint named minio:
// - MODE=term (default phase): TLS terminator in front of plain MinIO.
//   This MinIO build does not pick up filesystem certs (proved on GitHub:
//   ERR_SSL_WRONG_VERSION_NUMBER), so a bench terminator presents the cert;
//   nginx TLS verification and MinIO signature verification are unchanged.
// - MODE=double: the store double for what MinIO cannot do: redirect/error
//   codes with a leaking Location, cut and wrong-size transfers, slow drip,
//   bait headers. Signatures are not verified here; MinIO phase verifies.
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import { FILE_TXT } from './pages-lib.mjs';

const CERT = process.env.CERT || '/certs/minio.crt';
const KEY = process.env.KEY || '/certs/minio.key';
const SEEN = process.env.SEEN || '/state/store-seen.jsonl';
const FILE = Buffer.from(FILE_TXT, 'utf8');

function record(req) {
  try { fs.appendFileSync(SEEN, JSON.stringify({ method: req.method, url: req.url, headers: req.headers }) + '\n'); }
  catch { /* bench only */ }
}

function terminator(req, res) {
  record(req);
  const target = new URL(process.env.TARGET || 'http://minioplain:9000');
  const up = http.request({
    host: target.hostname, port: target.port, method: req.method, path: req.url,
    headers: { ...req.headers, host: 'minio' },
  }, (ur) => {
    const h = { ...ur.headers };
    delete h.connection; delete h['keep-alive']; delete h['transfer-encoding'];
    res.writeHead(ur.statusCode, h);
    ur.pipe(res);
  });
  up.on('error', (e) => { if (!res.headersSent) res.writeHead(502); res.end(String(e)); });
  req.pipe(up);
}

function double(req, res) {
  record(req);
  const path = new URL(req.url, 'https://store').pathname;
  const m = path.match(/^\/benchbucket\/double\/(.+)$/);
  const mode = m ? m[1] : 'ok';
  if (/^\d{3}$/.test(mode) && Number(mode) >= 300) {
    const code = Number(mode);
    res.writeHead(code, {
      'Content-Type': 'application/xml',
      Location: 'https://minio:9000/benchbucket/file.txt?X-Amz-Signature=LEAKSENTINEL123',
      'x-amz-request-id': 'req-bait',
    });
    return res.end('<Error><Code>Double</Code><Message>LEAKSENTINEL123</Message></Error>');
  }
  if (mode === 'cut') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '100000' });
    res.write(Buffer.alloc(1000, 'c'));
    return setTimeout(() => res.socket?.destroy(), 50);
  }
  if (mode === 'wrongsize') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '9999' });
    return res.end('short');
  }
  if (mode === 'slow') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '10000000' });
    const t = setInterval(() => { try { res.write('x'); } catch { clearInterval(t); } }, 100);
    res.on('close', () => clearInterval(t));
    return;
  }
  if (mode === 'big') {
    const body = Buffer.alloc(3 * 1024 * 1024, 'b');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) });
    return res.end(body);
  }
  // Default ok object, dressed with bait headers nginx must hide.
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(FILE.length),
    ETag: '"double-etag"',
    'Last-Modified': 'Wed, 01 Jan 2020 00:00:00 GMT',
    Expires: 'Wed, 01 Jan 2020 00:00:00 GMT',
    'Set-Cookie': 'evil=1',
    'x-amz-request-id': 'req-bait',
    'x-amz-version-id': 'v-bait',
    'Access-Control-Allow-Origin': '*',
    'Content-Security-Policy': 'default-src *',
  });
  return res.end(FILE);
}

const handler = process.env.MODE === 'double' ? double : terminator;
const server = https.createServer({ cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) }, handler);
server.listen(9000, '0.0.0.0', () => console.log('store listening on 9000, mode', process.env.MODE || 'term', 'cert', CERT));
