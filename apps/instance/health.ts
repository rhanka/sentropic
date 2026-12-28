import { createServer } from 'node:http';
import type { Config } from './config.ts';
import type { Service } from './registry.ts';

type State = 'starting' | 'stopped' | ReturnType<Service['state']>;

export function health(config: Config, signal: AbortSignal, services: ReadonlyMap<string, Service>) {
  const states = new Map<string, State>();
  function change(id: string, state: State) {
    if (state === 'stopped' && !states.has(id)) return;
    if (states.get(id) === state) return;
    states.set(id, state);
    console.log(JSON.stringify({ event: 'module', id, state, hash: config.hash }));
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (req.url === '/healthz/control' || req.url === '/readyz/control') {
      const probes = [...services.values()].filter(s => s.probe);
      if (signal.aborted || probes.length !== 1) return res.writeHead(503).end();
      try {
        const result = await probes[0].probe!(new Request('http://localhost' + req.url));
        if (!result) return res.writeHead(404).end();
        res.setHeader('Content-Type', result.headers.get('Content-Type') ?? 'application/json');
        return res.writeHead(result.status).end(Buffer.from(await result.arrayBuffer()));
      } catch { return res.writeHead(503).end(); }
    }
    if (!['/livez', '/readyz', '/functions'].includes(req.url ?? '')) return res.writeHead(404).end();
    const functions = config.modules.map(({ id, entry }) => {
      const state = states.get(id) ?? 'starting';
      return { id, state, ready: !signal.aborted && (state === 'serving' || state === 'locked'), contract: entry.contract };
    });
    const ok = req.url !== '/readyz' || (!signal.aborted && functions.every((f, i) => config.modules[i].relay || f.ready));
    res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: config.version, hash: config.hash, functions }));
  });
  return { server, change };
}
