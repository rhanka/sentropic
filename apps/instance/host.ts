import { randomUUID } from 'node:crypto';
import { IncomingMessage, Server, ServerResponse, STATUS_CODES } from 'node:http';
import type { Socket } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { anyDomain, isOwnDomain, matches, type Config, type Slot } from './config.ts';
import { createClusterMeshPlugin, createClusterMeshRuntime, createClusterMeshUpgradeBridge } from './mesh.mjs';
import { health } from './health.ts';
import type { Factory, Service } from './registry.ts';
import { BindingError } from './bindings.ts';
import { Hono } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { createRelay } from './relay.ts';
import { publicReads, visitorDigest } from './public-reads.ts';
import { noteRead, readLog } from './read-log.ts';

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
// Borrowed places only need room for the 1 MiB proxy upload and framing.
const borrowedBytes = 2 * 1024 * 1024, maxUnclaimed = 8;

function discardUpload(req: IncomingMessage, socket: Socket, limit: number) {
  const close = () => socket.destroy();
  const deadline = setTimeout(close, discardMs).unref();
  let bytes = 0;
  // HTTP parses each read first. A cancelled Fetch reader has no request socket
  // or end event, and pushing into the destroyed stream pauses the socket.
  const count = (chunk: Buffer) => {
    try {
      if (req.complete || (bytes += chunk.length) >= limit) close();
      else if (req.destroyed) socket.resume();
    } catch { close(); }
  };
  // Installing a data listener detaches Node's native HTTP resume handler.
  // Let it restart a paused TCP read before switching to wire byte accounting.
  const watch = () => {
    try { socket.on('data', count); } catch { close(); }
  };
  socket.once('close', () => {
    clearTimeout(deadline);
    socket.off('resume', watch);
    socket.off('data', count);
  });
  if (socket.isPaused()) {
    socket.once('resume', watch);
    socket.resume();
  } else watch();
  if (req.destroyed) return;
  // An abandoned Fetch body would pause the request again as soon as its queue filled.
  req.unpipe();
  req.removeAllListeners('data');
  req.removeAllListeners('readable');
  req.resume();
}

function closeOnRefusal(req: IncomingMessage, res: ServerResponse) {
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    // An echo may still be reading the upload when it sends its first bytes.
    if (args[0] >= 400 && !req.complete && !this.headersSent) {
      this.shouldKeepAlive = false;
      if (this.hasHeader('connection')) this.setHeader('Connection', 'close');
      // Explicit headers override shouldKeepAlive, including raw pairs from the relay.
      const headers = args.at(-1);
      if (Array.isArray(headers)) {
        const raw = Array.isArray(headers[0]) ? headers.flat() : headers;
        args[args.length - 1] = raw.map((value, i) =>
          i % 2 && String(raw[i - 1]).toLowerCase() === 'connection' ? 'close' : value);
      } else if (headers && typeof headers === 'object') {
        args[args.length - 1] = Object.fromEntries(Object.entries(headers).map(([key, value]) =>
          [key, key.toLowerCase() === 'connection' ? 'close' : value]));
      }
    }
    return Reflect.apply(writeHead, this, args);
  };
}

export async function serve(config: Config, {
  startMs = 45_000, drainMs = 5000, root = '/run/instance/secrets', assets = '/workspace/host/assets'
} = {}) {
  const drain = new AbortController();
  const { signal } = drain;
  const discarding = new Set<Socket>();
  const unclaimed = new Set<Socket>();
  const invalid = new Set<Socket>();
  function releaseDiscard(socket: Socket) {
    discarding.delete(socket);
    unclaimed.delete(socket);
    invalid.delete(socket);
  }
  function atCapacity(pool: Set<Socket>, limit: number) {
    if (pool.size < limit) return false;
    // A destroyed socket can still be waiting for its close event this turn.
    for (const socket of pool) if (socket.destroyed) releaseDiscard(socket);
    return pool.size >= limit;
  }
  function protectEarlyReply(req: IncomingMessage, res: ServerResponse) {
    if (!req.headers['transfer-encoding'] && !(Number(req.headers['content-length']) > 0)) return;
    closeOnRefusal(req, res);
    res.prependOnceListener('finish', () => {
      if (res.statusCode < 400 || req.complete || signal.aborted) return;
      const socket = res.socket ?? req.socket;
      if (!socket || socket.destroyed) return;
      try {
        // Only defer a close Node has already announced. Leave keep-alive,
        // shutdown and overflow to Node's own finish listener.
        const response = res as ServerResponse & { _last?: boolean };
        if (response._last !== true) return;
        // A 421 can borrow idle capacity. A 400/404 takes precedence over it
        // but must in turn yield to a real refusal when the pool fills.
        const pool = res.statusCode === 421 ? unclaimed :
          res.statusCode === 400 || res.statusCode === 404 ? invalid : undefined;
        if (pool === unclaimed && atCapacity(unclaimed, maxUnclaimed)) return;
        if (atCapacity(discarding, maxDiscards)) {
          const victim = unclaimed.values().next().value ?? (!pool && invalid.values().next().value);
          if (pool === unclaimed || !victim) return;
          victim.destroy();
          releaseDiscard(victim);
        }
        // Node 24 checks _last to call destroySoon after freeing the slot.
        response._last = false;
        socket.once('close', () => releaseDiscard(socket));
        discarding.add(socket);
        pool?.add(socket);
        discardUpload(req, socket, pool ? borrowedBytes : discardBytes);
      } catch {
        socket.destroy();
      }
    });
  }
  class PublicRequest extends IncomingMessage {
    constructor(socket: Socket) {
      super(socket);
      // The final upload read can also start a new request. Stop it before
      // Node answers Expect or a missing Host, ahead of the request event.
      if (discarding.has(socket)) socket.destroy();
    }
  }
  class PublicServer extends Server {
    // A clientError listener would also disable Node's default 400/408/431
    // handling on ordinary requests. Suppress only a second reply during discard.
    override emit(event: string, ...args: unknown[]) {
      if (event === 'clientError' && discarding.has(args[1] as Socket)) {
        (args[1] as Socket).destroy();
        return true;
      }
      return super.emit(event, ...args);
    }
  }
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
  const journal = readLog();
  const digestVisitor = visitorDigest();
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
      http: getRequestListener(plugin.fetch, { overrideGlobalObjects: false, autoCleanupIncoming: false }), upgrade: bridge.handle,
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
      const error = (cause: Error) => reject(Error(`instance: ${id} listen failed`, { cause }));
      server.once('error', error);
      server.listen(port, '0.0.0.0', () => { server.off('error', error); resolve(); });
    });
  }
  try {
    await listen(status.server, config.host.health, 'health');
    for (const port of new Set(config.modules.map(s => s.port))) {
      const groups = [...config.claims].filter(([, group]) => group[0].port === port);
      const open = groups.find(([pattern]) => pattern === anyDomain)?.[1];
      const publicGates = config.modules.filter(slot => slot.use === 'pages' && slot.port === port)
        .map(slot => publicReads(slot, journal, noteRead, digestVisitor)).filter(gate => gate !== undefined);
      function publicRead(req: IncomingMessage) {
        if (!publicGates.length) return;
        const hosts = req.headersDistinct.host;
        if (hosts?.length !== 1) return;
        const [host] = hosts[0].split(':', 1);
        for (const gate of publicGates) {
          const page = gate.match(host);
          if (page !== undefined) return { gate, page };
        }
      }
      function refusePublicTunnel(req: IncomingMessage) {
        const read = publicRead(req);
        if (!read) return false;
        const res = new ServerResponse(req);
        try { res.assignSocket(req.socket); } catch {
          // A preceding HTTP response can still own a pipelined socket.
          read.gate.refuse(req, res, read.page, false);
          req.socket.destroy();
          return true;
        }
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.socket.end());
        if (!read.gate.refuse(req, res, read.page)) res.writeHead(405).end();
        return true;
      }
      function select(req: IncomingMessage) {
        if (signal.aborted) return 503;
        const name = authority(req, port);
        if (!name || name.includes('{')) return 421;
        const group = groups.find(([pattern]) => matches(pattern, name))?.[1] ??
          (open && isOwnDomain(name, open[0].refusedDomains) ? open : undefined);
        if (!group) return 421;
        const path = req.url!.split('?', 1)[0];
        const slot = group.find(s => s.mount === '/' || path === s.mount || path.startsWith(s.mount + '/'));
        if (!slot) return 404;
        const handler = handlers.get(slot.id);
        if (path === handler?.contractPath && !slot.hosts.includes(name)) return 404;
        return handler ?? 503;
      }
      const server = new PublicServer({
        IncomingMessage: PublicRequest, headersTimeout: 10000, requestTimeout: 30000
      }, (req, res) => {
        if (discarding.has(req.socket)) return;
        protectEarlyReply(req, res);
        const read = publicRead(req);
        if (read?.gate.refuse(req, res, read.page)) return;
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
        if (discarding.has(req.socket) || refusePublicTunnel(req)) return;
        const handler = select(req);
        if (typeof handler === 'number')
          return socket.end(`HTTP/1.1 ${handler} ${STATUS_CODES[handler]}\r\nConnection: close\r\n\r\n`);
        handler.upgrade(req, socket, head);
      });
      server.on('connect', (req, socket) => {
        socket.on('error', () => socket.destroy());
        if (discarding.has(req.socket) || !refusePublicTunnel(req)) socket.destroy();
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
