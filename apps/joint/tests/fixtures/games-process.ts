import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { FromThread, ToThread } from '../../src/protocol.ts';

const send = (message: FromThread) => process.send!(message);
const { MODE, PORT, DESCENDANT_PORT } = process.env;
if (MODE === 'crash') process.exit(1);
if (MODE === 'loop') {
  process.send!({ type: 'listening', target: null });
  while (true) { /* Never sends a valid listening message. */ }
}

if (DESCENDANT_PORT) {
  // This process deliberately remains alive if its parent leaves.
  const descendant = spawn(process.execPath, ['-e', `
    require('node:http').createServer((req, res) => res.end('descendant'))
      .listen(${Number(DESCENDANT_PORT)}, '127.0.0.1');
  `], { env: {}, stdio: 'ignore' });
  descendant.unref();
}

const buffers: Buffer[] = [];
const server = createServer((req, res) => {
  switch (req.url) {
    case '/healthz':
      if (MODE !== 'silent') res.end();
      return;
    case '/env':
      res.end(JSON.stringify({ env: process.env, args: process.execArgv, pid: process.pid }));
      return;
    case '/fill':
      buffers.push(Buffer.alloc(96 * 1024 * 1024, 0xab));
      res.end();
      return;
    case '/crash':
      res.end(() => process.exit(1));
      return;
    default: res.end();
  }
});
server.listen(Number(PORT), '127.0.0.1', () => send({ type: 'listening', target: { port: Number(PORT) } }));
process.on('message', (message: ToThread) => {
  if (message.type === 'stop' && MODE !== 'ignore-stop') {
    server.closeAllConnections();
    server.close(() => process.disconnect?.());
  }
});
