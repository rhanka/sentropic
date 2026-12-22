import type { Server } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { FromThread, ThreadData, ToThread } from './protocol.ts';

interface PagesModule {
  createPagesServer(options: { env: Record<string, string | undefined> }): Server;
}

const port = parentPort!;
const { root, port: listenPort } = workerData as ThreadData;
const send = (message: FromThread) => { port.postMessage(message); };
let server: Server | undefined;
let stopping = false;

function stop() {
  stopping = true;
  if (!server) return;
  // Requests in progress finish, then Pages closes its own connections and the thread
  // ends by itself. The supervisor cuts it if that takes too long.
  server.close();
  setInterval(() => { server!.closeIdleConnections(); }, 100).unref();
  port.unref();
}

port.on('message', (message: ToThread) => { if (message.type === 'stop') stop(); });

const { createPagesServer } = await import(pathToFileURL(join(root, 'server/app.ts')).href) as PagesModule;
if (stopping) process.exit(0);
try {
  // Pages erases its secrets from this environment, which belongs to this thread alone.
  server = createPagesServer({ env: process.env });
} catch {
  // Startup errors can carry setting values from client constructors: the message stays here.
  send({ type: 'refused' });
  process.exit(0);
}
const host = new URL(process.env.PUBLIC_URL!).host;
server.listen(listenPort, '0.0.0.0', () => {
  const address = server!.address();
  if (address && typeof address === 'object') send({ type: 'listening', target: { port: address.port, host } });
});
