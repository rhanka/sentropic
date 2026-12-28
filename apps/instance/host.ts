import { randomUUID } from 'node:crypto';
import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { matches, type Config, type Slot } from './config.ts';
import { createClusterMeshPlugin, createClusterMeshRuntime, createClusterMeshUpgradeBridge } from './mesh.mjs';
import { health } from './health.ts';
import type { Factory, Service } from './registry.ts';
import { BindingError } from './bindings.ts';
import { Hono } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { createRelay } from './relay.ts';

const workerFactory: Factory = async ({ slot }) => {
  const relay = createRelay(slot.relay!);
  function createRouter() {
    const router = new Hono();
    router.all('*', async c => {
      const { incoming, outgoing } = c.env as HttpBindings;
      await relay.handler(incoming, outgoing);
      const sent = new Response(null, { headers: { 'x-hono-already-sent': 'true' } });
      void sent.body;
      return sent;
    });
    return router;
  }
  return { module: { enabled: true, namespace: slot.entry.namespace, createRouter },
    state: () => relay.ready() ? 'serving' : 'unavailable', stop: relay.stop, close: relay.close };
};

function authority(req: IncomingMessage, port: number) {
  const hosts = req.headersDistinct.host;
  if (hosts?.length !== 1 || !req.url?.startsWith('/') || req.url.startsWith('//')) return;
  const [name, suffix, ...extra] = hosts[0].split(':');
  if (extra.length || (suffix !== undefined && suffix !== String(port))) return;
  return name;
}

// Match @hono/node-server's discard limits and the largest allowed relay pool.
const discardBytes = 64 * 1024 * 1024, discardMs = 500, maxDiscards = 96;

function discardUpload(req: IncomingMessage, discarding: Set<Socket>) {
  const { socket } = req;
  discarding.add(socket);
  const close = () => socket.destroy();
  const deadline = setTimeout(close, discardMs).unref();
  let bytes = 0;
  // Count wire bytes, including chunk framing, even when HTTP discards the body itself.
  const count = (chunk: Buffer) => {
    if ((bytes += chunk.length) >= discardBytes) close();
  };
  socket.on('data', count);
  // A sender may stop at the refusal. Close before HTTP answers its premature EOF with a 400.
  socket.prependOnceListener('end', close);
  req.once('end', close);
  socket.once('close', () => {
    clearTimeout(deadline);
    socket.off('data', count);
    socket.off('end', close);
    req.off('end', close);
    discarding.delete(socket);
  });
  // An abandoned Fetch body would pause the request again as soon as its queue filled.
  req.unpipe();
  req.removeAllListeners('data');
  req.resume();
}

function protectEarlyReply(req: IncomingMessage, res: ServerResponse, discarding: Set<Socket>, signal: AbortSignal) {
  if (!req.headers['transfer-encoding'] && !(Number(req.headers['content-length']) > 0)) return;
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    if (!req.complete) {
      this.shouldKeepAlive = false;
      this.prependOnceListener('finish', deferClose);
    }
    return Reflect.apply(writeHead, this, args);
  };
  function deferClose() {
    const { socket } = req;
    if (req.complete || socket.destroyed || signal.aborted || discarding.size >= maxDiscards) return;
    // Node 24 calls destroySoon in its finish listener for Connection: close.
    // Defer only that call. The response still closes and frees its relay slot now.
    const destroySoon = socket.destroySoon;
    socket.destroySoon = () => {
      socket.destroySoon = destroySoon;
      discardUpload(req, discarding);
    };
  }
}

export async function serve(config: Config, {
  startMs = 45_000, drainMs = 5000, root = '/run/instance/secrets', assets = '/workspace/host/assets'
} = {}) {
  const drain = new AbortController();
  const { signal } = drain;
  const discarding = new Set<Socket>();
  const generationId = randomUUID();
  const deny = async () => { throw Error('missing authority'); };
  const runtime = createClusterMeshRuntime({
    generationId, config: { capacity: { poolSize: 1 } },
    context: { verify: deny }, receipts: { append: deny }, registration: { authorize: deny }
  });
  const services = new Map<string, Service>();
  const status = health(config, signal, services);
  const retired = new Map<string, Promise<boolean>>();
  const listeners: (() => Promise<boolean>)[] = [];
  const handlers = new Map<string, ReturnType<typeof view>>();
  const retries = new Set<NodeJS.Timeout>();
  const attempts = new Set<AbortController>();
  const failed = (id: string, phase: string) => console.error(`instance: ${id} ${phase} failed`);
  let closing: Promise<void> | undefined;
  function halt(id: string, service: Service) {
    try { service.stop(); return true; } catch { failed(id, 'close'); return false; }
  }
  async function release(id: string, service: Service) {
    try { await service.close(); return true; } catch { failed(id, 'close'); return false; }
  }
  async function stop() {
    drain.abort();
    for (const socket of discarding) socket.destroy();
    const stopped = Array.from(services, ([id, service]) => halt(id, service));
    for (const attempt of attempts) attempt.abort();
    for (const timer of retries) clearTimeout(timer);
    const closed = await Promise.all(listeners.map(closeListener => closeListener()));
    for (const { id } of config.modules) status.change(id, 'stopped');
    if (stopped.includes(false) || closed.includes(false)) throw Error('module shutdown failed');
  }
  const close = () => closing ??= stop();

  function view(slot: Slot, { module, authority }: Service) {
    if (!module.enabled || module.namespace !== slot.entry.namespace) throw Error('invalid namespace');
    const mounts = { [module.namespace]: slot.mount };
    const scoped = authority && { context: authority.context, receipts: authority.receiptPort, generationId };
    const namespaces = [scoped ? {
      ...module, createRouter: () => module.createRouter(scoped),
      createUpgrade: () => module.createUpgrade?.(scoped)
    } : module];
    const plugin = createClusterMeshPlugin({ runtime, namespaces, mounts });
    plugin.onError((_, c) => c.body(null, 500));
    const bridge = createClusterMeshUpgradeBridge({
      namespaces, mounts, signal, generationId,
      context: runtime.context, receipts: runtime.receiptPort
    });
    return {
      http: getRequestListener(plugin.fetch, { overrideGlobalObjects: false }), upgrade: bridge.handle,
      contractPath: (slot.mount === '/' ? '' : slot.mount) + '/assets/instance-contract.json',
      contract: JSON.stringify({ id: slot.id, contract: slot.entry.contract }),
    };
  }

  async function start(slot: Slot, attempt = 0) {
    const { id } = slot;
    status.change(id, 'starting');
    const cancel = new AbortController();
    attempts.add(cancel);
    const active = cancel.signal;
    let phase = 'load';
    function onSuperseded() {
      if (signal.aborted || active.aborted) return;
      handlers.delete(id);
      const current = services.get(id);
      services.delete(id);
      attempts.delete(cancel);
      cancel.abort();
      status.change(id, 'unavailable');
      if (current) {
        const stopped = halt(id, current);
        retired.set(id, release(id, current).then(closed => stopped && closed));
      }
    }
    function poll(current: Service) {
      let state: ReturnType<Service['state']> = 'unavailable';
      try {
        const value = current.state();
        if (value === 'locked' || value === 'serving') state = value;
      } catch { /* Keep the last probe failure private. */ }
      if (!active.aborted) status.change(id, state);
    }
    function retry() {
      if (active.aborted) return;
      status.change(id, 'unavailable');
      failed(id, phase);
      attempts.delete(cancel);
      cancel.abort();
      const timer = setTimeout(() => {
        retries.delete(timer);
        void start(slot, attempt + 1);
      }, [1000, 5000, 30000][Math.min(attempt, 2)]);
      retries.add(timer);
    }
    const limit = setTimeout(retry, startMs).unref();
    active.addEventListener('abort', () => clearTimeout(limit), { once: true });
    let service: Service | undefined;
    try {
      const factory = slot.relay ? workerFactory : await slot.entry.load();
      if (active.aborted) return;
      phase = 'start';
      service = await factory({
        runtime, root, assets: assets + '/' + slot.use, instance: config.instance,
        slot, generationId, signal: active, onSuperseded
      });
      if (active.aborted) return;
      phase = 'namespace';
      const handler = view(slot, service);
      if (active.aborted) return;
      handlers.set(id, handler);
      services.set(id, service);
      const current = service;
      service = undefined; // Published services are disposed by shutdown or supersession.
      phase = 'activate';
      try { current.activate?.(); } catch {
        if (!active.aborted) {
          handlers.delete(id);
          services.delete(id);
          service = current;
        }
        throw Error();
      }
      if (active.aborted) return;
      const timer = setInterval(() => poll(current), 1000).unref();
      active.addEventListener('abort', () => clearInterval(timer), { once: true });
      poll(current);
    } catch (error) {
      if (error instanceof BindingError) phase = error.message;
      retry();
    } finally {
      clearTimeout(limit);
      if (service && active.aborted) {
        halt(id, service);
        await release(id, service);
      }
    }
  }

  async function listen(server: Server, port: number, id: string) {
    const sockets = new Set<Socket>();
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    listeners.push(async () => {
      const slots = config.modules.filter(slot => slot.port === port);
      function dispose({ id }: Slot) {
        const service = services.get(id);
        return service ? release(id, service) : retired.get(id) ?? true;
      }
      const ended = new Promise<void>(resolve => server.close(() => resolve()));
      const force = () => { for (const socket of sockets) socket.destroy(); };
      // Local modules own their control responses and upgrade handshakes (up to 14.8 s).
      const limit = setTimeout(force, 16_000);
      const local = slots.filter(slot => !slot.relay).map(dispose);
      const grace = Promise.withResolvers<void>();
      const timer = setTimeout(grace.resolve, drainMs);
      await Promise.race([ended, grace.promise]);
      clearTimeout(timer);
      // A relay can share this port with a local module. Cancel only its own requests.
      const relays = slots.filter(slot => slot.relay).map(dispose);
      const results = await Promise.all([...local, ...relays]);
      clearTimeout(limit);
      force();
      await ended;
      return results.every(Boolean);
    });
    await new Promise<void>((resolve, reject) => {
      const error = () => reject(Error(`instance: ${id} listen failed`));
      server.once('error', error);
      server.listen(port, '0.0.0.0', () => { server.off('error', error); resolve(); });
    });
  }
  try {
    await listen(status.server, config.host.health, 'health');
    for (const port of new Set(config.modules.map(s => s.port))) {
      const groups = [...config.claims].filter(([, group]) => group[0].port === port);
      function select(req: IncomingMessage) {
        if (signal.aborted) return 503;
        const name = authority(req, port);
        if (!name || name.includes('{')) return 421;
        const group = groups.find(([pattern]) => matches(pattern, name))?.[1];
        if (!group) return 421;
        const path = req.url!.split('?', 1)[0];
        const slot = group.find(s => s.mount === '/' || path === s.mount || path.startsWith(s.mount + '/'));
        if (!slot) return 404;
        const handler = handlers.get(slot.id);
        if (path === handler?.contractPath && !slot.hosts.includes(name)) return 404;
        return handler ?? 503;
      }
      const server = createServer({ headersTimeout: 10000, requestTimeout: 30000 }, (req, res) => {
        if (discarding.has(req.socket)) return req.socket.destroy();
        protectEarlyReply(req, res, discarding, signal);
        const handler = select(req);
        if (typeof handler === 'number') return res.writeHead(handler, { Connection: 'close' }).end();
        if (req.method === 'GET' && req.url === handler.contractPath) {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          return res.end(handler.contract);
        }
        void handler.http(req, res);
      });
      server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => socket.destroy());
        if (discarding.has(req.socket)) return socket.destroy();
        const handler = select(req);
        if (typeof handler === 'number')
          return socket.end(`HTTP/1.1 ${handler} ${STATUS_CODES[handler]}\r\nConnection: close\r\n\r\n`);
        handler.upgrade(req, socket, head);
      });
      await listen(server, port, groups[0][1][0].id);
    }
  } catch (error) {
    await close();
    throw error;
  }
  for (const slot of config.modules) void start(slot);
  return { close };
}
