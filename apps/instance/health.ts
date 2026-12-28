import { createServer } from 'node:http';
import type { Config } from './config.ts';
import type { Service } from './registry.ts';

type State = 'starting' | 'stopped' | ReturnType<Service['state']>;

export function health(config: Config, signal: AbortSignal) {
  const states = new Map<string, State>();
  function change(id: string, state: State) {
    if (state === 'stopped' && !states.has(id)) return;
    if (states.get(id) === state) return;
    states.set(id, state);
    console.log(JSON.stringify({ event: 'module', id, state, hash: config.hash }));
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (!['/livez', '/readyz', '/functions'].includes(req.url ?? '')) return res.writeHead(404).end();
    const functions = config.modules.map(({ id }) => {
      const state = states.get(id) ?? 'starting';
      return { id, state, ready: !signal.aborted && (state === 'serving' || state === 'locked') };
    });
    const ok = req.url !== '/readyz' || functions.every(f => f.ready);
    res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: config.version, hash: config.hash, functions }));
  });
  return { server, change };
}
