import type { TestContext } from 'node:test';
import type { BrowserRecord } from '../../../src/broker/protocol.ts';
import type { BrowserHandlers } from '../../../src/ui/catalogue/transport.ts';
import { bootstrapRemoteShell } from '../../../src/ui/shell/app.ts';
import { browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './browser.ts';

const headers = { 'content-type': 'application/json' };
const session = { userId: 'owner-1', email: 'owner@sent-tech.ca', tenantId: 'sentropic', expiresAt: 1_900_000_000_000 };

/**
 * Stands for the servers of one site, one after the other, as the contract of the stop orders says them word for word: the
 * real one comes with another change. What it has written outlives a server, and nothing else does.
 */
export function stopSite(t: TestContext) {
  const fixture = browserFixture();
  const { root, window, sockets } = fixture;
  // What outlives a server: each stop that was written, by its number, and the one in force.
  const receipts = new Map<string, boolean>();
  let inForce: string | undefined;
  let generation = 41;
  // What dies with it.
  let up = true;
  let writing: string | undefined;

  let now = 0;
  const timers = new Set<{ at: number; run(): void }>();
  let shell: { dispose(): void } | undefined;
  const site = {
    root, window, receipts, die, load,
    /** What becomes of the next stop that reaches the server. */
    fate: 'written' as 'written' | 'waits' | 'dies before it writes' | 'dies before it answers',
    signedOut: false,
    legacy: false as boolean | 'empty',
    /** Everything that reached a server, in order. */
    log: [] as string[],
    get card() { return [...root.querySelectorAll('.remote-latch-banner:not([hidden]) > *')].map((node) => node.textContent); },
    /** Another server takes over. It knows what was written, and nothing else. */
    serve() { up = true; },
    /** The two taps of a person. */
    async stop() {
      button(root, 'Stop all').click();
      button(root, 'Confirm stop all').click();
      await settled();
    },
    /** Another screen lifts the stop with a passkey. */
    lift() { inForce = undefined; generation += 1; say(); },
    async advance(ms: number) {
      for (const until = now + ms; ;) {
        const [next] = [...timers].filter(({ at }) => at <= until).sort((a, b) => a.at - b.at);
        now = next?.at ?? until;
        if (!next) return;
        timers.delete(next);
        next.run();
        await settled();
      }
    },
  };
  t.after(async () => { shell?.dispose(); await window.happyDOM.close(); });
  return site;

  /** Opens the page, or loads it again in the same browser. */
  async function load() {
    shell?.dispose();
    shell = await bootstrapRemoteShell(root, {
      fetchImpl, connect, terminal: fixture.terminal,
      schedule(delay, run) {
        const timer = { at: now + delay, run };
        timers.add(timer);
        return () => { timers.delete(timer); };
      },
    });
    await settled();
  }

  function die() {
    up = false;
    writing = undefined;
    sockets.at(-1)?.handlers.close({ code: 1006 });
  }

  function connect(handlers: BrowserHandlers) {
    const socket = fixture.connect(handlers);
    socket.send = (record: BrowserRecord) => {
      if (record.t === 'term.open' || record.t === 'resume') {
        site.log.push(record.t);
        queueMicrotask(() => socket.emit({ ...opened, ch: record.ch }));
      }
      return true;
    };
    queueMicrotask(() => {
      if (!up) { handlers.close({ code: 1006 }); return; }
      socket.ready();
      say();
    });
    return socket;
  }

  /** What the site says of itself on each link, and at each change. It gives its list only while it serves. */
  function say() {
    const socket = sockets.at(-1)!;
    const orderId = writing ?? inForce;
    socket.emit({
      t: 'conn.state', ch: 0, mode: orderId ? 'restricted' : 'full', control: inForce ? 'killed' : 'active', latches: inForce ? ['killed'] : [],
      persisted: !writing, ...(orderId && !site.legacy && { orderId }), stateGeneration: String(generation),
      controlGrant: false, brokerFencePending: false, recoveryAvailable: true,
    });
    if (orderId) return;
    socket.emit(snapshotPart(1, 'desk', 'a', [work]));
    socket.emit(snapshotEnd(2, 'desk', 'a'));
  }

  async function fetchImpl(input: URL | RequestInfo, init?: RequestInit): Promise<Response> {
    // A request takes its time: what the server says first on a new link is there before it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!up) throw new TypeError('Failed to fetch');
    if (input === '/auth/session') return new Response(JSON.stringify(session), { status: site.signedOut ? 401 : 200, headers });
    if (input !== '/api/v1/kill') return new Response(null, { status: 404 });
    const { orderId, revokeKey } = JSON.parse(String(init?.body));
    // The two numbers are the same, or this is not the contract.
    site.log.push(new Headers(init?.headers).get('idempotency-key') === orderId ? orderId : 'two numbers');
    if (site.signedOut) return new Response(null, { status: 401 });
    if (site.legacy) { inForce = orderId; say(); return site.legacy === 'empty' ? new Response() : Response.json({ ok: true }); }
    const known = receipts.get(orderId);
    const answer = (status: number, code?: string, persisted = true) => new Response(JSON.stringify({
      fenced: Boolean(inForce ?? writing), persisted, enforced: status === 200, ...(code && { code }),
      stateGeneration: String(generation), orderId, ok: status === 200,
    }), { status, headers: { ...headers, ...(status === 503 && { 'retry-after': '2' }) } });
    if (known !== undefined && known !== revokeKey) return answer(409, 'order-conflict', false);
    if (known !== undefined) return inForce ? answer(200) : answer(409, 'order-lifted', false);
    if (site.fate === 'dies before it writes') { die(); throw new TypeError('Failed to fetch'); }
    if (site.fate === 'waits') {
      writing = orderId;
      say();
      return answer(503, 'stop-pending', false);
    }
    receipts.set(orderId, revokeKey);
    inForce = orderId;
    writing = undefined;
    generation += 1;
    if (site.fate === 'dies before it answers') { die(); throw new TypeError('Failed to fetch'); }
    // It closes the pages without a last word: the next link says the rest.
    sockets.at(-1)!.handlers.close({ code: 1000 });
    return answer(200);
  }
}

/** Lets every answer that is on its way arrive. */
export async function settled() {
  for (let turn = 0; turn < 6; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
}
