// The store of the bench: one TLS endpoint named minio.
// MODE=front: TLS in front of the real MinIO, whose pinned build does not load the bench certificate. Everything else is passed on.
// MODE=double: what MinIO cannot do on request. It checks no signature; the MinIO phase does.
import { randomBytes } from "node:crypto";
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { CPU_PAGE, FILES, PAGES, padPage } from './pages.mjs';

// What a store, or a machine in front of it, may add to an answer. The visitor must see none of it.
const BAIT = `Accept-Ranges Access-Control-Allow-Credentials Access-Control-Allow-Headers Access-Control-Allow-Methods Access-Control-Allow-Origin
  Access-Control-Expose-Headers Access-Control-Max-Age Age Alt-Svc Cache-Control Clear-Site-Data Content-Disposition Content-Encoding
  Content-Language Content-Location Content-MD5 Content-Security-Policy Content-Security-Policy-Report-Only Content-Type
  Cross-Origin-Embedder-Policy Cross-Origin-Opener-Policy Cross-Origin-Resource-Policy ETag Expires Last-Modified Link Location
  Permissions-Policy Referrer-Policy Refresh Server Service-Worker-Allowed Set-Cookie SourceMap Strict-Transport-Security Vary Via
  WWW-Authenticate X-Accel-Charset X-Accel-Expires X-Accel-Redirect X-Amz-Checksum-Crc32 X-Amz-Checksum-Crc32c
  X-Amz-Checksum-Crc64nvme X-Amz-Checksum-Sha1 X-Amz-Checksum-Sha256 X-Amz-Checksum-Type X-Amz-Delete-Marker X-Amz-Expiration X-Amz-Id-2
  X-Amz-Missing-Meta X-Amz-Mp-Parts-Count X-Amz-Object-Lock-Legal-Hold X-Amz-Object-Lock-Mode X-Amz-Object-Lock-Retain-Until-Date
  X-Amz-Replication-Status X-Amz-Request-Charged X-Amz-Request-Id X-Amz-Restore X-Amz-Server-Side-Encryption
  X-Amz-Server-Side-Encryption-Aws-Kms-Key-Id X-Amz-Server-Side-Encryption-Bucket-Key-Enabled
  X-Amz-Server-Side-Encryption-Customer-Algorithm X-Amz-Server-Side-Encryption-Customer-Key-Md5 X-Amz-Storage-Class X-Amz-Tagging-Count
  X-Amz-Version-Id X-Amz-Website-Redirect-Location X-Content-Type-Options X-Frame-Options X-Iplb-Instance X-Iplb-Request-Id
  X-Openstack-Request-Id X-Ratelimit-Limit X-Ratelimit-Remaining X-Trans-Id X-XSS-Protection`.split(/\s+/);
const bait = { ...Object.fromEntries(BAIT.map((name) => [name, 'LEAK'])), 'X-Accel-Limit-Rate': '1', 'X-Accel-Buffering': 'no' };
const certificate = (name) => ({ cert: fs.readFileSync(`/state/certs/${name}.crt`), key: fs.readFileSync(`/state/certs/${name}.key`) });
let held = 0, silent = 0; // transfers kept open; TLS connections closed without a request
const noise = randomBytes(65_536);

function front(req, res) {
  const { method, url: path, headers } = req;
  const up = http.request({ host: 'plainminio', port: 9000, method, path, headers }, (from) => {
    const { connection, 'keep-alive': _, 'transfer-encoding': __, ...rest } = from.headers;
    from.pipe(res.writeHead(from.statusCode, rest));
  });
  req.pipe(up.on('error', () => res.destroy()));
}

function double(req, res) {
  req.socket.asked = true;
  const { pathname } = new URL(req.url, 'https://minio'), key = pathname.replace('/benchbucket/', ''), name = key.replace(/^double\/|\.html$/g, '');
  const send = (status, body, headers = {}) => res.writeHead(status, { 'Content-Length': body.length, ...headers }).end(body, 'latin1');
  if (pathname.startsWith('/control/certificate/')) { server.setSecureContext(certificate(pathname.split('/')[3])); return send(200, 'ok'); }
  if (pathname === '/control/held') return send(200, String(held));
  if (pathname === '/control/silent') return send(200, String(silent));
  fs.appendFileSync('/state/seen.jsonl', `${JSON.stringify({ method: req.method, url: req.url, headers: req.rawHeaders })}\n`);
  const object = key.endsWith('.html') ? ((key === "double/cpu.html" ? CPU_PAGE : PAGES[key]) ?? padPage(key) ?? PAGES['page.html']).html : FILES[key] ?? FILES['file.txt'];
  if (/^\d{3}$/.test(name)) return send(+name, '<Error>LEAK</Error>', bait);
  if (name === 'short') return send(200, object.slice(0, 5)); // a clean answer, shorter than the object
  if (name === 'cut') { // half of what was announced, then the connection drops
    res.writeHead(200, { 'Content-Length': 100_000 }).write(object.padEnd(50_000, '-'), 'latin1');
    return setTimeout(() => res.destroy(), 200);
  }
  if (name === 'hold') { // two buffers of nginx, then nothing until the visitor leaves
    held++; res.on('close', () => { held--; });
    return res.writeHead(200, { 'Content-Length': 10_000_000 }).write(Buffer.alloc(40_960, 'h'));
  }
  if (name === 'flood' || name === "gzip-flood") { // 100 MiB, as fast as nginx takes them
    let left = 1600; const part = name === "gzip-flood" ? noise : Buffer.alloc(65_536, 'f'), more = () => { while (left-- > 0 && res.write(part)); };
    held++; res.on('close', () => { held--; }).on('drain', more).writeHead(200, { 'Content-Length': left * part.length });
    return more();
  }
  if (name.startsWith('drip-')) { // 128 KiB per second for the given number of seconds
    let left = Number(name.slice(5)) * 4;
    res.writeHead(200, { 'Content-Length': left * 32_768 });
    const timer = setInterval(() => (left-- > 0 ? res.write(Buffer.alloc(32_768, 'd')) : (clearInterval(timer), res.end())), 250);
    return res.on('close', () => clearInterval(timer));
  }
  const [from, to] = req.headers.range?.match(/\d+/g) ?? [];
  if (!from) return send(200, object, bait);
  const part = object.slice(+from, +to + 1);
  return send(206, part, { ...bait, 'Content-Range': `bytes ${from}-${+from + part.length - 1}/${object.length}` });
}

const server = https.createServer(certificate('minio'), process.env.MODE === 'double' ? double : front);
server.on('secureConnection', (socket) => socket.on('close', () => { if (!socket.asked) silent++; })).on('tlsClientError', () => { silent++; });
server.listen(Number(process.env.PORT ?? 9000));
process.on('SIGTERM', () => process.exit());
