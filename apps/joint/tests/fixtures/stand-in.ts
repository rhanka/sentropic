// A function that can fail in every way the supervisor must contain. It speaks the thread
// protocol like the real entries, and answers /healthz and /readyz like Pages.
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import type { FromThread, ThreadData, ToThread } from '../../src/protocol.ts';

const send = (message: FromThread) => { parentPort!.postMessage(message); };
const { port = 0 } = workerData as ThreadData;
const start = process.env.STAND_IN_START;
let ready = process.env.STAND_IN_READY !== 'no';
let ignoreStop = false;
/** Work left when the stop is asked, in milliseconds. */
let stopMs = start === 'slow' ? 500 : 0;
let fillOnStop = false;

const spin = (milliseconds: number) => { const end = performance.now() + milliseconds; while (performance.now() < end); };

if (start === 'refuse') { send({ type: 'refused', reason: 'STAND_IN_START says no' }); process.exit(0); }
if (start === 'throw') throw new Error(`cannot start with ${process.env.STAND_IN_SECRET}`);
if (start === 'loop') spin(Infinity);

const kept: unknown[] = [];
/** One allocation larger than the whole limit: no reading of the heap can come in time. */
const fillAtOnce = () => { kept.push(new Array(70_000_000).fill(0)); };
if (start === 'fill-at-once') setTimeout(fillAtOnce, 500);
const actions: Record<string, (res: ServerResponse) => void> = {
  '/healthz': (res) => { res.end('ok'); },
  '/readyz': (res) => { res.writeHead(ready ? 200 : 503).end(); },
  '/whoami': (res) => { res.end(JSON.stringify({ threadId, env: process.env })); },
  '/erase': (res) => { delete process.env.STAND_IN_SECRET; res.end(); },
  '/unready': (res) => { ready = false; res.end(); },
  '/throw': (res) => { res.end(); setImmediate(() => { throw new TypeError(`leak ${process.env.STAND_IN_SECRET}`); }); },
  '/reject': (res) => { res.end(); void Promise.reject(new Error(`leak ${process.env.STAND_IN_SECRET}`)); },
  '/loop': (res) => { res.end(); setImmediate(() => { spin(Infinity); }); },
  '/pause': (res) => { res.end(); setImmediate(() => { spin(400); }); },
  // About 1 MB every 2 ms, held for ever: the heap grows little by little up to its limit.
  '/fill': (res) => { res.end(); setInterval(() => { kept.push(Array.from({ length: 16_000 }, (_, i) => ({ i }))); }, 2); },
  // Holds about 60 MB, and throws away far more than that.
  '/churn': (res) => {
    res.end();
    const piece = () => Array.from({ length: 16_000 }, (_, i) => ({ i }));
    while (kept.length < 100) kept.push(piece());
    setInterval(() => { for (let i = 0; i < 4; i += 1) piece(); kept[Math.floor(Math.random() * kept.length)] = piece(); }, 2);
  },
  '/superseded': (res) => { res.end(); send({ type: 'superseded' }); setTimeout(() => process.exit(0), 50); },
  // Keeps about 100 MB more while it finishes.
  '/fill-on-stop': (res) => { fillOnStop = true; stopMs = 500; res.end(); },
  '/ignore-stop': (res) => { ignoreStop = true; res.end(); },
  '/slow': (res) => { setTimeout(() => { res.end('finished'); }, 500); },
};
const server = createServer((req, res) => { (actions[req.url ?? ''] ?? ((r: ServerResponse) => { r.writeHead(404).end(); }))(res); });
const listen = () => {
  server.listen(port, '127.0.0.1', () => {
    send({ type: 'listening', target: { port: (server.address() as AddressInfo).port } });
  });
};
if (start === 'slow') setTimeout(listen, 30_000).unref(); else listen();
parentPort!.on('message', (message: ToThread) => {
  if (message.type !== 'stop' || ignoreStop) return;
  if (fillOnStop) for (let i = 0; i < 160; i += 1) kept.push(Array.from({ length: 16_000 }, (_, n) => ({ n })));
  setTimeout(() => {
    server.close();
    setInterval(() => { server.closeIdleConnections(); }, 20).unref();
    parentPort!.unref();
  }, stopMs);
});
