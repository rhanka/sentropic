import { createHash } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { ChatEvent, Fields } from '../../../src/ui/chat/reader.ts';

export function mockDigest(t: TestContext) {
  return t.mock.method(crypto.subtle, 'digest', async (_algorithm: AlgorithmIdentifier, data: BufferSource) => {
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    return Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer;
  });
}

const qualified = 'installed-qualified';
export const capabilities: Fields = { state: 'capabilities', revision: 4, structuredDeltas: qualified, readyForInput: true, literalInput: qualified };

/** Lets the streams and the promises go on. Time does not move. */
export async function flow() { for (let turn = 0; turn < 30; turn++) await new Promise((resolve) => setImmediate(resolve)); }

/** The site side of one conversation: a test says what each request receives. A number is a refusal, a promise that never ends a silence. */
export function conversationSite() {
  /** `bootstrap` completes each answer. After the last page comes the start of the conversation. */
  const next: { bootstrap: object | number; pages: (object | number)[]; writes: (object | number)[] } = { bootstrap: {}, pages: [], writes: [] };
  const calls: { path: string; pathname: string; query: string; headers: Headers; body?: any }[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let frames = 0;
  const write = (event: string, data: object, id?: string) => {
    const frame = `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    try { stream!.enqueue(new TextEncoder().encode(frame)); } catch { /* the page has left this stream */ }
  };
  /** A `Response` has its own status and its own body. */
  const answer = (value: object | number, status = 200) =>
    value instanceof Response ? value : typeof value === 'number' ? new Response(null, { status: value }) : Response.json(value, { status });
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input), 'https://remote.example');
    const path = url.pathname.split('/').at(-1)!;
    calls.push({ path, pathname: url.pathname, query: url.search, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === 'bootstrap') return answer(typeof next.bootstrap === 'number' ? next.bootstrap : { cursor: 'start', events: [], ...next.bootstrap });
    if (path === 'history') return answer(await next.pages.shift() ?? { events: [], before: null, partial: false });
    if (path !== 'stream') return answer(await next.writes.shift() ?? { disposition: 'pending' }, 202);
    return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        write('stream_ready', { data: { resync: false } });
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  /** Each event has its own place, `c1`, `c2`… */
  async function tell(events: readonly ChatEvent[]) {
    for (const { type, ...row } of events) write(type, row, 'c' + ++frames);
    await flow();
  }
  return {
    next, calls, fetch: fetcher, tell,
    asked: (path: string) => calls.filter((call) => call.path === path),
    /** What the feed says of itself. */
    say: (data: Fields) => tell([{ type: 'status', streamId: 'view:' + (frames + 1), sequence: 1, data } as ChatEvent]),
    async signal(event: string, data: object) { write(event, data); await flow(); },
    async cut() { stream!.close(); await flow(); },
  };
}
