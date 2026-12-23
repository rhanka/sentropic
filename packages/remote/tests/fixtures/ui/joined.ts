import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { BrowserFrame, BrowserRecord } from '../../../src/broker/protocol.ts';
import { mountRemote } from '../../../src/ui/catalogue/index.ts';
import type { BrowserHandlers, BrowserTransport } from '../../../src/ui/catalogue/transport.ts';
import { b64, scenario, terminal } from '../broker/scenario.ts';
import { browserFixture, button } from './browser.ts';

/** The real page on the real broker; only the sockets and the workstation are played. */
export async function joined(t: TestContext) {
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
        // This site asks for no passkey, so its hint would keep the page from typing.
        const deliver = (frame: BrowserFrame) => frame.t !== 'conn.state' && queue.push(() => handlers.frame(frame, Buffer.byteLength(JSON.stringify(frame))));
        peer.socket.frames.forEach(deliver);
        peer.socket.write = (frame) => { peer?.socket.frames.push(frame); deliver(frame); return true; };
        handlers.open();
        pump();
      },
      cut() { drop(); handlers.close(); },
    });
    return { send(record) { sent.push(record); peer?.send(record); return true; }, close: drop };
  };
  const app = mountRemote(f.root, {
    connect, terminal: f.terminal, autoReconnect: true, fetchImpl: async () => new Response(null, { status: 404 }),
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

  const node = s.node();
  await pages[0].open();
  node.catalogue();
  pump();
  button(f.root, 'Unnamed session').click();
  pump();
  node.opened();
  output(node, 1, 'before the cut');
  button(f.root, 'Take control').click();
  node.receive({ t: 'term.ctl.state', ch: node.socket.last('term.open').ch, ...terminal, state: 'granted', epoch: 7 });
  pump();
  assert.equal(shown().status, 'You have control');
  type();
  assert.equal(node.socket.all('term.in').length, 1, 'the page can type before the cut');
  node.receive({ t: 'term.in.ack', ch: node.socket.last('term.in').ch, inSeq: 1, result: 'applied' });
  pump();
  const drop = (target = node) => { target.drop(); pump(); };
  return { s, f, app, node, pages, retries, pump, output, shown, type, drop };
}
