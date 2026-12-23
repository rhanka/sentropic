// Stands for Remote in the heap gate: it answers the checks, and once asked it fills the
// memory of its thread with small objects, about 2 MB every 25 ms, as a leak would.
import { createServer } from 'node:http';

export const port = 19_090;

export function readMondayServerConfig() { return {}; }

export function createMondayRemoteRuntime() {
  const kept: object[][] = [];
  const server = createServer((req, res) => {
    if (req.url === '/fill') setInterval(() => { kept.push(Array.from({ length: 20_000 }, (_, index) => ({ index, text: `row ${index}` }))); }, 25);
    res.end(JSON.stringify({ pg: true, audit: true, brokerGeneration: '1', latches: [] }));
  });
  return {
    async start() {
      await new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve); });
      return { publicPort: 0, healthPort: port };
    },
    async stop() { server.close(); server.closeAllConnections(); },
  };
}
