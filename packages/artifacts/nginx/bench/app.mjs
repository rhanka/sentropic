// Bench application on a Unix socket: replays contracts, signs real MinIO
// URLs, seeds MinIO at startup. Stands in for the Pages files door.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { presignGet, signedHeaders, sha256hex } from './sigv4.mjs';
import { OBJECTS, INJECTED, ACCENT_INJECTED, findFor } from './pages-lib.mjs';

const SOCK = process.env.SOCK || '/sockrw/files.sock';
const HOST = process.env.SIGN_HOST || 'minio';
const BUCKET = process.env.BUCKET || 'benchbucket';
const AK = process.env.AK || 'minioadmin';
const SK = process.env.SK || 'minioadmin';
const CA = fs.readFileSync(process.env.CA_FILE || '/state/certs/ca.crt');
const VECTORS = JSON.parse(fs.readFileSync(process.env.VECTORS || '/pkg/contract-vectors.json', 'utf8')).vectors;
const byId = new Map(VECTORS.map((v) => [v.id, v]));
const DEFAULT_ACCOUNT = sha256hex('bench-account-a');
let seeded = false;
// Header values travel as latin1 bytes; refold UTF-8 text so nginx inserts
// the original UTF-8 bytes (see README).
const refold = (s) => Buffer.from(String(s), 'utf8').toString('latin1');
const bodyBytes = (o) => (Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body, 'utf8'));
const cacheFor = (type) => (type.startsWith('text/html') ? 'private, no-cache' : 'public, max-age=60');
const cspFor = (type) => (type.startsWith('text/html') ? "default-src 'none'; script-src 'unsafe-inline'" : "default-src 'none'");

function logSigned(url) {
  try { fs.appendFileSync(process.env.SIGNED_LOG || '/state/signed.log', url + '\n'); } catch { /* bench only */ }
}


function presign(bucket, key, range) {
  const url = presignGet({ host: HOST, path: `/${bucket}/${key}`, accessKey: AK, secret: SK, extraHeaders: range ? { range } : {} });
  logSigned(url); return url;
}

function yesHeaders({ bucket, key, type, account, range, findReplace, disp }) {
  const h = {
    'X-Accel-Redirect': '@private_file_1',
    'X-Object-Contract': '1',
    'X-Object': presign(bucket, key, range),
    'X-Object-Account': account,
    'Content-Type': type,
    'Cache-Control': cacheFor(type),
    'Content-Security-Policy': cspFor(type),
    Vary: 'Accept-Language',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=()',
  };
  if (range) h['X-Object-Range'] = range;
  if (!type.startsWith('text/html')) h['Accept-Ranges'] = 'bytes';
  if (findReplace) { h['X-Object-Find'] = refold(findReplace.find); h['X-Object-Replace'] = refold(findReplace.replace); }
  if (disp) h['Content-Disposition'] = `attachment; filename="${key.split('/').pop()}"`;
  return h;
}

function send(res, status, headers, body = '') { res.writeHead(status, headers); res.end(body); }
const sendJson = (res, status, obj, extra = {}) =>
  send(res, status, { 'Content-Type': 'application/json', ...extra }, JSON.stringify(obj));

function fileRoute(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // file, bucket, key...
  const bucket = parts[1];
  const key = parts.slice(2).join('/');
  const obj = OBJECTS[key];
  const type = obj?.type ?? 'application/octet-stream';
  if (req.method === 'HEAD') {
    return send(res, 200, {
      'Content-Type': type,
      'Content-Length': String(obj ? bodyBytes(obj).length : 0),
      'Cache-Control': cacheFor(type),
      'X-Record': 'head-record',
    });
  }
  if (req.method !== 'GET') return sendJson(res, 405, { code: 'method' });
  if (!obj && !key.startsWith('double/')) return sendJson(res, 404, { code: 'not_found' }, { 'X-Record': 'nf-record' });
  const account = /^[0-9a-f]{64}$/.test(url.searchParams.get('account') || '') ? url.searchParams.get('account') : DEFAULT_ACCOUNT;
  const disp = url.searchParams.get('disp') === '1';
  if (type.startsWith('text/html')) {
    const body = obj.body.toString();
    if (body === '') return send(res, 200, { 'Content-Type': type, 'Cache-Control': cacheFor(type) }, INJECTED);
    const f = findFor(body);
    if (!f) return sendJson(res, 422, { code: 'no_insertion' }, { 'X-Record': 'refuse-record' });
    const script = key === 'accents.html' ? ACCENT_INJECTED : INJECTED;
    const replace = f.after ? script + f.find : f.find + script;
    return send(res, 200, yesHeaders({ bucket, key, type, account, findReplace: { find: f.find, replace }, disp }));
  }
  const range = url.searchParams.get('range') || null;
  if (range && !/^bytes=\d+-\d+$/.test(range)) return sendJson(res, 400, { code: 'bad_range' });
  return send(res, 200, yesHeaders({ bucket, key, type, account, range, disp }));
}

function vectorRoute(req, res, id) {
  const v = byId.get(id);
  if (!v) return sendJson(res, 404, { code: 'no_vector' });
  const headers = { ...v.app.headers };
  if (headers['X-Object'] === 'AUTO') {
    headers['X-Object'] = presign(BUCKET, v.objectKey || 'file.txt', headers['X-Object-Range'] || null);
  }
  const body = v.app.body ?? '';
  if (req.method === 'HEAD') {
    if (body && headers['Content-Length'] === undefined) headers['Content-Length'] = String(Buffer.byteLength(body));
    return send(res, v.app.status, headers);
  }
  return send(res, v.app.status, headers, body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://app');
  if (url.pathname === '/ping') return seeded ? send(res, 200, {}, 'ok') : send(res, 503, {}, 'seeding');
  if (url.pathname === '/echo') return sendJson(res, 200, { headers: req.headers, url: req.url });
  if (url.pathname.startsWith('/vector/')) return vectorRoute(req, res, url.pathname.slice('/vector/'.length));
  if (url.pathname.startsWith('/file/')) return fileRoute(req, res, url);
  return sendJson(res, 404, { code: 'app404' });
});

function minioRequest(method, path, body = Buffer.alloc(0), contentType) {
  return new Promise((resolve, reject) => {
    const headers = signedHeaders({ method, host: HOST, path, accessKey: AK, secret: SK, body });
    if (contentType) headers['Content-Type'] = contentType;
    const req = https.request({ host: HOST, port: 9000, path, method, headers, ca: CA }, (r) => {
      r.resume(); r.on('end', () => resolve(r.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function seed() {
  for (let i = 0; i < 60; i++) {
    try {
      await minioRequest('PUT', `/${BUCKET}`);
      for (const [key, obj] of Object.entries(OBJECTS)) {
        const s = await minioRequest('PUT', `/${BUCKET}/${key}`, bodyBytes(obj), obj.type);
        if (s >= 300) throw new Error(`PUT ${key} -> ${s}`);
      }
      seeded = true;
      console.log('app seeded', Object.keys(OBJECTS).length, 'objects');
      return;
    } catch (e) {
      if (i === 59) { console.error('app seed failed', e.message); process.exit(1); }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

try { fs.unlinkSync(SOCK); } catch { /* stale socket from a previous run */ }
server.listen(SOCK, () => { try { fs.chmodSync(SOCK, 0o777); } catch { /* bench probe runs as another uid */ } console.log('app listening on', SOCK); seed(); });

