import { openConversation } from './browser.ts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { BrowserFrame, BrowserRecord, TrunkRecord } from '../../../src/broker/protocol.ts';
import { mountChatRoutes } from '../../../src/server/chat-routes.ts';
import { chatStream } from '../../../src/server/chat-stream.ts';
import { mountWithTerminal } from './standalone.ts';
import type { BrowserHandlers, BrowserTransport } from '../../../src/ui/catalogue/transport.ts';
import { QUIET_MS } from '../../../src/ui/chat/feed.ts';
import type { ChatEvent } from '../../../src/ui/chat/reader.ts';
import { attachment, b64, origin, scenario, terminal } from '../broker/scenario.ts';
import type { Scenario } from '../broker/scenario.ts';
import { browserFixture, button } from './browser.ts';
import { storyteller } from './story.ts';

const cookie = '__Host-remote=valid';
const owner = { ...attachment, siteSessionId: 'session', expiresAt: 8 * 60 * 60_000 };

/** The routes of the conversation on this broker, as `main.ts` mounts them. */
function chatRoutes({ service, clock }: Scenario): typeof fetch {
  const app = new Hono();
  mountChatRoutes(app, {
    origin, now: clock.now, views: service.chatViews, receipts: service.chatReceipts, start: service.startChat,
    resolveChatView: service.resolveChatView, stream: (reader) => chatStream(reader, clock),
    verifyOwnerSession: async ({ headers }) => headers.get('cookie') === cookie ? owner : null,
  });
  return async (path, init) => app.request(String(path), { ...init, headers: { ...init?.headers, cookie, 'sec-fetch-site': 'same-origin' } });
}

/** The workstation that `s.node()` plays, whose link can also be quiet: a ping of the site waits for its pong. */
function workstation(s: Scenario) {
  const { socket, link } = s.dialTrunk();
  assert.ok(link);
  const receive = (record: TrunkRecord, bytes?: number) => link.receive(record, bytes);
  return {
    socket, receive,
    catalogue() {
      receive({ v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId: 'snapshot', part: 0,
        rows: [{ sid: terminal.sid, operable: true, workStatus: 'working', generation: terminal.generation, incarnation: terminal.incarnation }] }, 300);
      receive({ v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId: 'snapshot',
        partCount: 1, totalRows: 1, truncatedRows: 0 }, 180);
    },
    opened(ch = socket.last('term.open').ch, epoch: number | null = null) {
      receive({ t: 'term.opened', ch, ...terminal, status: 'running', latestSeq: 0, gap: false, modePrefix: '',
        controllerEpoch: epoch ?? 0, holderKind: epoch === null ? 'none' : 'remote', size: { cols: 80, rows: 24 } });
    },
    drop: () => link.disconnect(),
    quiet: (quiet: boolean) => link.quiet?.(quiet),
  };
}

/**
 * The page and a standalone controller on the real broker; only the sockets and the workstation are played. With `events`
 * the workstation shares a conversation too, and the page reads it from the real routes.
 */
export async function joined(t: TestContext, events?: readonly ChatEvent[]) {
  const s = scenario(t);
  const f = browserFixture();
  const queue: (() => void)[] = [];
  const pages: { sent: BrowserRecord[]; open(): Promise<void>; cut(): void }[] = [];
  const retries: (() => void)[] = [];
  const pump = () => { for (let next = queue.shift(); next; next = queue.shift()) next(); };
  const connect = (handlers: BrowserHandlers): BrowserTransport => {
    let peer: Awaited<ReturnType<typeof s.browser>> | undefined;
    const sent: BrowserRecord[] = [];
    const drop = () => { const last = peer; peer = undefined; last?.drop(); };
    pages.push({
      sent,
      async open() {
        peer = await s.browser();
        // This site asks for no passkey, and its hint says that it gave none: the page would not type.
        const said = (frame: BrowserFrame) => frame.t === 'conn.state' ? { ...frame, controlGrant: true } : frame;
        const deliver = (frame: BrowserFrame) => queue.push(() => handlers.frame(said(frame), Buffer.byteLength(JSON.stringify(frame))));
        peer.socket.frames.forEach(deliver);
        peer.socket.write = (frame) => { peer?.socket.frames.push(frame); deliver(frame); return true; };
        handlers.open();
        pump();
      },
      cut() { drop(); handlers.close(); },
    });
    return { send(record) { sent.push(record); peer?.send(record); return true; }, close: drop };
  };
  const app = mountWithTerminal(f.root, {
    connect, terminal: f.terminal, autoReconnect: true,
    fetchImpl: events ? chatRoutes(s) : async () => new Response(null, { status: 404 }),
    schedule(_delay, retry) { retries.push(retry); return () => { retries.length = 0; }; },
  });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const output = (node: ReturnType<typeof s.node>, seq: number, text: string) => {
    node.receive({
      t: 'term.out', ch: node.socket.last('term.open').ch, sid: terminal.sid, incarnation: terminal.incarnation,
      firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: b64(text),
    });
    pump();
  };
  const shown = () => ({
    panels: f.root.querySelectorAll('#terminal-panel > section').length,
    text: Buffer.concat(f.surfaces.at(-1)!.chunks).toString(),
    status: f.root.querySelector('#terminal-panel [role="status"]')?.textContent,
  });
  const type = () => f.surfaces.at(-1)!.callbacks.key('x');

  /** This workstation tells the conversation to each reader that the site opens on it. */
  const share = (node: ReturnType<typeof s.node>) => {
    const { socket } = node;
    const { write } = socket;
    let sequence = 0;
    const story = storyteller(events ?? [], (told) => {
      const record = { ...told, s: ++sequence };
      node.receive(record, trunkRecordJcsBytes(record).length);
    });
    socket.write = (frame) => {
      if (frame.t === 'x-sx-watch') setImmediate(() => { if (!socket.closed) story.read(frame); });
      return write(frame);
    };
    return story;
  };
  /** Lets the requests and the streams go on, then gives a new reading the quiet moment that shows it. */
  const settle = async () => {
    for (const pause of [0, QUIET_MS]) {
      await new Promise((resolve) => setTimeout(resolve, pause));
      for (let turn = 0; turn < 60; turn++) { pump(); await new Promise((resolve) => setImmediate(resolve)); }
    }
  };

  const node = workstation(s);
  const story = share(node);
  await pages[0].open();
  node.catalogue();
  pump();
  openConversation(f.root, 'Unnamed session').click();
  pump();
  node.opened();
  output(node, 1, 'before the cut');
  // Whoever takes control before a conversation is known stays in the terminal: here it is there first.
  if (events) await settle();
  button(f.root, 'Take control').click();
  node.receive({ t: 'term.ctl.state', ch: node.socket.last('term.open').ch, ...terminal, state: 'granted', epoch: 7 });
  pump();
  assert.equal(shown().status, 'You have control');
  if (!events) {
    type();
    assert.equal(node.socket.all('term.in').length, 1, 'the page can type before the cut');
    node.receive({ t: 'term.in.ack', ch: node.socket.last('term.in').ch, inSeq: 1, result: 'applied' });
    pump();
  }
  const drop = (target = node) => { target.drop(); pump(); };
  return { s, f, app, node, story, share, pages, retries, pump, settle, output, shown, type, drop };
}
