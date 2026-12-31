// The application of the bench, behind the same kind of Unix socket as the Pages files door. It signs real addresses for MinIO.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { answerOf, CONTRACT, SOCKET } from './lib.mjs';
import { AGENT, CPU_PAGE, FILES, PAGES, SCRIPTS, findText, padPage } from './pages.mjs';
import { presignGet, signedHeaders } from './sigv4.mjs';

const STORE = { host: 'minio:9000', accessKey: 'minioadmin', secret: 'minioadmin' };
let ready = process.env.SEED !== '1';
const TYPES = { html: "text/html; charset=utf-8", css: "text/css", js: "text/javascript", json: "application/json", svg: "image/svg+xml" };

function sign(path, range) {
  const address = presignGet({ ...STORE, path, extraHeaders: range ? { range } : {} });
  fs.appendFileSync('/state/signed.log', `${address}\n`); // the log test looks for each of these
  return address;
}

/** A yes for /file/<key>?range=&account=&download, made from the two valid answers of the contract file. */
function fileAnswer(method, key, query, encoding) {
  const page = key.endsWith('.html') ? (key === "double/cpu.html" ? CPU_PAGE : PAGES[key]) ?? padPage(key) ?? PAGES['page.html'] : undefined;
  const type = TYPES[key.split(".").at(-1)] ?? CONTRACT.yes[page ? "page" : "file"]["X-Object-Type"];
  const no = (status, headers, body) => ({ status, headers: { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Record': 'kept', ...headers }, body });
  const length = (page?.html ?? FILES[key] ?? "").length;
  const eligible = !!TYPES[key.split(".").at(-1)] && (length >= 1024 || key.startsWith("double/"));
  const vary = CONTRACT.yes.file.Vary + (eligible ? ", Accept-Encoding" : "");
  const gzip = eligible && !query.has("range") && encoding === "gzip";
  if (method === "HEAD") return no(200, { Vary: vary, ...(gzip ? { "Content-Encoding": "gzip" } : { "Content-Length": length }) }, "");
  if (page?.html === '') return no(200, {}, SCRIPTS);
  const headers = { ...CONTRACT.yes[page ? 'page' : 'file'] }, range = query.get('range') ?? undefined;
  if (eligible) headers.Vary = vary;
  if (TYPES[key.split(".").at(-1)]) headers["X-Object-Type"] = type;
  if (gzip) headers["X-Accel-Redirect"] = "@private_text_1";
  if (page) {
    const text = findText(page);
    if (!text) return no(422, { 'Content-Type': 'application/json' }, '{"code":"no_usable_text"}');
    headers['X-Object-Find'] = text.find;
    headers['X-Object-Replace'] = text.after ? SCRIPTS + text.find : text.find + SCRIPTS;
  }
  if (range) headers['X-Object-Range'] = range;
  if (query.has('account')) headers['X-Object-Account'] = query.get('account');
  if (query.has('download')) headers['X-Object-Disposition'] = 'attachment; filename="a b.txt"';
  headers['X-Object'] = sign(`/benchbucket/${key}`, range);
  const size = Object.entries(headers).reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0);
  if (query.has('size')) headers['X-Object-Replace'] += 'x'.repeat(query.get('size') - size); // header lines of exactly this many bytes
  return { status: 200, headers, body: '' };
}

/** A vector as written; the address is signed again unless the vector gives its own. The ending of the visitor's path is ignored. */
function vectorAnswer(id) {
  const vector = CONTRACT.vectors.find((v) => v.id === id), answer = answerOf(vector);
  if (answer.headers['X-Object'] && !vector.set?.['X-Object']) {
    answer.headers['X-Object'] = sign(answer.headers['X-Object'].split('?')[0], answer.headers['X-Object-Range']);
  }
  return answer;
}

const server = http.createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://app');
  const [, route, ...rest] = pathname.split('/'), key = rest.join('/');
  const { status, headers, body } =
    route === 'file' && ready ? fileAnswer(req.method, key, searchParams, req.headers["accept-encoding"]) :
    route === 'vector' ? vectorAnswer(key.replace(/\.\w+$/, '')) :
    route === 'echo' ? { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: req.url, headers: req.rawHeaders }) } :
    pathname === '/_reader/agent.js' ? { status: 200, headers: { 'Content-Type': 'text/javascript' }, body: AGENT } :
    { status: 404, headers: { 'Content-Type': 'application/json' }, body: '{"code":"not_found"}' };
  req.resume();
  res.writeHead(status, { ...(req.method === "HEAD" ? {} : { "Content-Length": Buffer.byteLength(body) }), ...headers }).end(body, 'latin1');
});

function put(path, body) {
  return new Promise((resolve, reject) => {
    const headers = { ...signedHeaders({ ...STORE, method: 'PUT', path, body }), Host: STORE.host, 'Content-Length': body.length };
    https.request({ host: 'minio', port: 9000, method: 'PUT', path, headers, ca: fs.readFileSync('/state/certs/ca.crt') }, (res) => {
      res.resume().on('end', () => (res.statusCode < 300 || path === '/benchbucket' ? resolve() : reject(new Error(`${path}: ${res.statusCode}`))));
    }).on('error', reject).end(body);
  });
}

async function seed() {
  await put('/benchbucket', Buffer.alloc(0));
  for (const [key, text] of [...Object.entries(FILES), ...Object.entries(PAGES).map(([name, page]) => [name, page.html])]) {
    await put(`/benchbucket/${key}`, Buffer.from(text, 'latin1'));
  }
  ready = true;
}

fs.rmSync(SOCKET, { force: true });
server.listen(SOCKET, async () => {
  fs.chmodSync(SOCKET, 0o660); // as in the pod: nginx runs under the same user
  for (let tries = 0; !ready && tries < 90; tries++) await seed().catch((e) => new Promise((next) => { console.log('seed:', e.message); setTimeout(next, 1000); }));
});
process.on('SIGTERM', () => process.exit());
