// The Remote site's page on the wire: the signed-in cookie the owner holds, the
// origin the mesh checks, and the JSON records of the browser upgrade. A page
// record has to reach the broker's own ingress this way — injected on the trunk it
// would name a channel the broker never opened for it.
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { Tier } from '../browser-gate/tier.ts';
import { ownerSignIn } from './site.ts';

export type BrowserRecord = Record<string, unknown>;
const isClosed = (code: number | undefined): boolean => code !== undefined;

export class SiteBrowser {
  readonly received: BrowserRecord[] = [];
  readonly #socket: WebSocket;
  #sequence = 0;
  #closeCode: number | undefined;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on('message', (data) => { this.received.push(JSON.parse(String(data)) as BrowserRecord); });
    socket.on('close', (code) => { this.#closeCode = code; });
  }

  /** Signs the owner in, then attaches the page socket the site's edge admits. */
  static async attach(tier: Tier, sessionCookie?: string): Promise<SiteBrowser> {
    const cookie = sessionCookie ?? await ownerSignIn(tier);
    const socket = new WebSocket(`wss://${new URL(tier.origin).host}/ws/v1`, { headers: { origin: tier.origin, cookie } });
    const browser = new SiteBrowser(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => { resolve(); });
      socket.once('error', (error) => { reject(error); });
      socket.once('close', (code) => { reject(new Error(`the browser socket closed ${String(code)} before it opened`)); });
    });
    return browser;
  }

  send(record: BrowserRecord): void {
    this.#socket.send(JSON.stringify({ v: 1, s: ++this.#sequence, ...record }));
  }

  /** The first record that matches, waiting up to `limitMs` for it to arrive. */
  async wait(predicate: (record: BrowserRecord) => boolean, limitMs = 10_000): Promise<BrowserRecord> {
    for (const started = Date.now(); Date.now() - started < limitMs; await sleep(20)) {
      const found = this.received.find(predicate);
      if (found !== undefined) return found;
      if (isClosed(this.#closeCode)) throw new Error(`the browser socket closed ${String(this.#closeCode)} before that record`);
    }
    const found = this.received.find(predicate);
    if (found !== undefined) return found;
    const seen = this.received.map((record) => String(record.t)).join(' ');
    throw new Error(`the page saw no matching record in ${limitMs} ms: ${seen === '' ? 'nothing' : seen}`);
  }

  /** Sends one record, then waits for the first later record that matches. */
  async ask(record: BrowserRecord, answers: (record: BrowserRecord) => boolean): Promise<BrowserRecord> {
    const from = this.received.length;
    this.send(record);
    return await this.waitFrom(from, answers);
  }

  /** The first record that matches at or after position `from` of what the page received. */
  async waitFrom(from: number, matches: (record: BrowserRecord) => boolean): Promise<BrowserRecord> {
    return await this.wait((candidate) => matches(candidate) && this.received.indexOf(candidate) >= from);
  }

  get closeCode(): number | undefined { return this.#closeCode; }

  close(): void { this.#socket.terminate(); }
}
