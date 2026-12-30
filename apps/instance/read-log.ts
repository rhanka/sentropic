import type { ServerResponse } from 'node:http';

export type ReadReason = 'ok' | 'redirect' | 'refused' | 'unavailable_page' | 'visitor_rate' | 'visitor_pause' | 'page_rate' |
  'all_rate' | 'busy' | 'key_capacity' | 'paused' | 'unavailable' | 'aborted';
export interface ReadStart { method: string | undefined; page: string | null; visitor: string | null; document: boolean }
export interface ReadLog { begin(res: ServerResponse, start: ReadStart): { refuse(reason: ReadReason): void } }

type Note = { bytes: number; release: string | null; html: boolean };
const notes = new WeakMap<ServerResponse, Note>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const visitorCode = /^[0-9a-f]{32}$/;
const maxWaiting = 1024;

/** Called by the relay for the response it fills. `bytes` adds up; nothing happens for a response without a log. */
export function noteRead(res: ServerResponse, { bytes, release, html }: { bytes?: number; release?: string; html?: boolean }): void {
  const note = notes.get(res);
  if (!note) return;
  if (bytes) note.bytes += bytes;
  if (release && uuid.test(release)) note.release = release;
  if (html) note.html = true;
}

function outcome(status: number): ReadReason {
  if (status === 404) return 'unavailable_page';
  if (status >= 500) return 'unavailable';
  if (status >= 400) return 'refused';
  return status >= 300 ? 'redirect' : 'ok';
}

/** Writes whole lines. A blocked sink keeps a bounded number of them; the others are counted, then reported. */
function lineWriter(sink: NodeJS.WritableStream, wall: () => number) {
  const waiting: string[] = [];
  let blocked = false, lost = 0;
  function write(line: string) {
    if (sink.write(line)) return;
    blocked = true;
    sink.once('drain', drain);
  }
  function drain() {
    blocked = false;
    while (waiting.length && !blocked) write(waiting.shift()!);
    if (blocked || !lost) return;
    const line = JSON.stringify({ event: 'pages.read.lost', v: 1, source: 'instance', ts: wall() / 1000, lost });
    lost = 0;
    write(line + '\n');
  }
  return (line: string) => {
    if (!blocked) write(line);
    else if (waiting.length < maxWaiting) waiting.push(line);
    else lost += 1;
  };
}

/** One JSON line per public read, at its finish or premature close. `wall` and `mono` give milliseconds. */
export function readLog(write: NodeJS.WritableStream = process.stdout, wall = Date.now, mono = () => performance.now()): ReadLog {
  const put = lineWriter(write, wall);
  return {
    begin(res, { method, page, visitor, document }) {
      const started = mono();
      const note: Note = { bytes: 0, release: null, html: false };
      notes.set(res, note);
      let refusal: ReadReason | undefined;
      let open = true;
      // A reply made in the host is one `end(body)`. The relay ends without a body and counts its own chunks.
      const end = res.end;
      res.end = function (this: ServerResponse, ...args: unknown[]) {
        const [body, encoding] = args;
        if (open && !res.writableEnded && (typeof body === 'string' || body instanceof Uint8Array))
          note.bytes += Buffer.byteLength(body, typeof encoding === 'string' ? encoding as BufferEncoding : undefined);
        return Reflect.apply(end, this, args);
      } as typeof end;
      const { socket } = res.req;
      function emit(complete: boolean) {
        if (!open) return;
        open = false;
        socket.off('close', cut);
        notes.delete(res);
        const status = res.headersSent ? res.statusCode : 0;
        const served = complete && method === 'GET' && status === 200;
        put(JSON.stringify({
          event: 'pages.read', v: 1, route: 'pages-public-content', source: 'instance', ts: wall() / 1000,
          method: method === 'GET' || method === 'HEAD' ? method : 'OTHER',
          page: page !== null && uuid.test(page) ? page : null, release: note.release,
          visitor: visitor !== null && visitorCode.test(visitor) ? visitor : null,
          status, bytes: method === 'HEAD' ? 0 : note.bytes, seconds: Math.max(0, Math.round(mono() - started) / 1000),
          complete, reason: refusal ?? (complete ? outcome(status) : 'aborted'), document: document && served && note.html,
        }) + '\n');
      }
      const cut = () => emit(false);
      res.once('finish', () => emit(true));
      res.once('close', cut);
      // A queued response of a pipelined connection has no socket yet, and hears nothing when the visitor leaves.
      socket.once('close', cut);
      return { refuse(reason) { refusal = reason; } };
    },
  };
}
