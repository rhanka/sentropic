// The owner's page on a Remote terminal, against the joint image: the counterparties of
// Remote's browser gate (edge, identity provider, workstation), mounted beside its code.
// The page only watches: typing needs the owner's passkey, which that gate proves.
import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

type Frame = Record<string, unknown> & { t: string };

// Ends with its terminal, as a shell does.
const clock = 'setInterval(() => console.log(Date.now()), 100); process.stdin.resume().on("end", () => process.exit())';

const directory = '/remote-gate';
const read = (name: string) => readFileSync(`${directory}/${name}`, 'utf8');
const load = async (path: string) => await import(`/app/${path}`);

/** Opens a terminal that prints the time every 100 ms, and follows it until `stop`. */
export async function watchTerminal(t: TestContext) {
  const { listenTierHosts } = await load('tests/browser-gate/tier-hosts.ts');
  const { dialWorkstation } = await load('tests/browser-gate/workstation.ts');
  const { SiteBrowser } = await load('tests/interop-gate/browser.ts');
  const { receiveWindow } = await load('src/ui/catalogue/transport.ts');
  const tier = JSON.parse(read('tier.json'));
  const lost: string[] = [];
  const record = (name: string, fields: object = {}) => {
    if (/^(trunk-|workstation-error|shell-error|term-close)/u.test(name)) lost.push(`${name} ${JSON.stringify(fields)}`);
  };
  const hosts = listenTierHosts(tier, directory, record);
  const sockets = new Set<Socket>();
  hosts.on('connection', (socket: Socket) => sockets.add(socket));
  // The two WebSockets are no longer connections of the server: end every socket.
  t.after(() => { hosts.close(); for (const socket of sockets) socket.destroy(); });
  // The broker refuses the workstation until its own start is complete.
  const dial = () => dialWorkstation({ tier, record, ca: read('ca.crt'), privateKey: createPrivateKey(read('workstation.pem')),
    sessions: () => [{ sid: 'gate-clock', name: 'Gate clock', workspaceId: 'ws-gate' }], refusesAcquire: () => true,
    shell: ['/usr/bin/node', '-e', clock] });
  for (let attempt = 1; !await dial().then(() => true, () => false); attempt += 1) {
    assert.ok(attempt < 60, `the workstation never reached Remote: ${lost.at(-1)}`);
    await delay(1000);
  }
  lost.length = 0;

  const page = await SiteBrowser.attach(tier);
  t.after(() => page.close());
  receiveWindow(1, (frame: object) => page.send(frame)).grant();
  const { nodeId } = await page.wait(({ t: name, rows }: Frame) => name === 'cat.snapshot.part' && (rows as unknown[]).length > 0);
  page.send({ t: 'term.open', ch: 2, nodeId, sid: 'gate-clock', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const opened = await page.wait((frame: Frame) => frame.t === 'term.opened' || frame.t === 'err');
  assert.equal(opened.t, 'term.opened', JSON.stringify(opened));
  const terminal = receiveWindow(2, (frame: object) => page.send(frame));
  terminal.grant();

  // Every frame that the page reads lets the broker send one more: a line proves both ways.
  const delays: number[] = [];
  let silence = 0;
  let last = Date.now();
  let watching = true;
  t.after(() => { watching = false; });
  const watch = (async () => {
    for (let seen = 0; watching; await delay(10)) {
      for (; seen < page.received.length; seen += 1) {
        const frame = page.received[seen] as Frame;
        if (frame.t !== 'term.out' || frame.ch !== 2) {
          if (frame.t === 'term.exit' || frame.t === 'err') lost.push(JSON.stringify(frame));
          continue;
        }
        const output = Buffer.from(frame.dataB64 as string, 'base64');
        terminal.consumed(output.length);
        const lines = output.toString().match(/\d{13}/gu) ?? [];
        for (const line of lines) delays.push(Date.now() - Number(line));
        silence = Math.max(silence, Date.now() - last);
        last = Date.now();
      }
      silence = Math.max(silence, Date.now() - last);
    }
  })();
  return {
    lines: () => delays.length,
    async stop() {
      watching = false;
      await watch;
      assert.equal(page.closeCode, undefined, 'the page is still connected');
      assert.deepEqual(lost, [], 'the workstation never lost its link');
      return { lines: delays.length, slowest: Math.max(...delays), silence };
    },
  };
}
