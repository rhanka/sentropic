// Store double for what MinIO cannot do: redirect/error codes with a
// leaking Location, cut and wrong-size transfers, slow drip, bait headers.
// Signatures are not verified here; the MinIO phase verifies them.
import https from 'node:https';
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

const server = https.createServer({ cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) }, (req, res) => {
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
});

server.listen(9000, '0.0.0.0', () => console.log('store double listening on 9000, cert', CERT));
