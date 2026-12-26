import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FromThread, ToThread } from './protocol.ts';

const send = (message: FromThread) => process.send?.(message);

if (process.env.NODE_ENV === 'production' && process.env.GAMES_ALLOW_PLACEHOLDER !== '1') {
  send({ type: 'refused', reason: 'the Games placeholder requires JOINT_GAMES_ALLOW_PLACEHOLDER=1 in production' });
  process.disconnect?.();
} else {
  const server = createServer((req, res) => {
    if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end(); return; }
    res.writeHead(req.url === '/healthz' || req.url === '/readyz' ? 200 : 404).end();
  });
  const stop = () => {
    server.close(() => { if (process.connected) process.disconnect?.(); });
  };
  process.on('message', (message: ToThread) => {
    if (message.type === 'stop') stop();
  });
  process.once('disconnect', stop);
  server.listen(Number(process.env.GAMES_PORT ?? 8082), '0.0.0.0', () => {
    send({ type: 'listening', target: { port: (server.address() as AddressInfo).port } });
  });
}
