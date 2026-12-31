import { SESSION_FILE_PIECE_BYTES, type SessionFileReply } from '#cluster-mesh/trunk';
import type { BrokerClock } from './protocol.ts';

export type UploadResult =
  { status: 201; file: string; name: string } | { status: number; reason: string };

export interface FileUpload {
  name: string;
  size: number;
  sha256: string;
  body: ReadableStream<Uint8Array>;
  signal: AbortSignal;
}

export function uploadRefusal(reason: string): UploadResult {
  const status = ({ 'file-type': 415, 'file-large': 413, 'file-full': 429,
    'not-controller': 403, excluded: 403, 'file-cut': 503 } as Record<string, number>)[reason] ?? 409;
  return { status, reason };
}

const window = 16;
const deadlineMs = 10_000;

/** One bounded window on the trunk. Hold the last piece until the complete HTTP length is known. */
export async function transferFile(file: FileUpload, clock: BrokerClock,
  send: (n: number, of: number, dataB64: string) => boolean,
  listen: (receive: (reply?: SessionFileReply) => void) => void): Promise<UploadResult> {
  const piece = Buffer.allocUnsafe(SESSION_FILE_PIECE_BYTES);
  const of = Math.max(1, Math.ceil(file.size / piece.length));
  const reader = file.body.getReader();
  let fill = 0;
  let length = 0;
  let sent = 0;
  let acked = 0;
  let result: UploadResult | undefined;
  let wake: (() => void) | undefined;
  let cancelTimer: (() => void) | undefined;
  const stop = () => {
    if (result) return;
    result = uploadRefusal('file-cut');
    cancelTimer?.();
    void reader.cancel().catch(() => {});
    wake?.();
  };
  const refreshDeadline = () => {
    cancelTimer?.();
    // The final piece is complete only after a kept or refused reply.
    cancelTimer = !result && (sent > acked || sent === of) ? clock.schedule(deadlineMs, stop) : undefined;
  };
  const wait = () => new Promise<void>(resolve => { wake = resolve; });
  listen(reply => {
    if (!reply) { stop(); return; }
    if (result) return;
    if (reply.kind === 'got') {
      if (reply.next !== acked + 1 || reply.next > sent) { stop(); return; }
      acked = reply.next;
    } else if (reply.kind === 'refused') {
      result = uploadRefusal(reply.reason);
      void reader.cancel().catch(() => {});
    } else {
      // A retained replay may settle immediately after piece zero.
      if (sent !== 1 && (sent !== of || acked !== of)) { stop(); return; }
      result = { status: 201, file: reply.file, name: reply.name };
    }
    refreshDeadline();
    wake?.();
  });
  const flush = async () => {
    while (!result && sent - acked >= window) await wait();
    if (!result) {
      const idle = sent === acked;
      if (!send(sent++, of, piece.subarray(0, fill).toString('base64'))) stop();
      if (idle) refreshDeadline();
    }
    fill = 0;
  };
  file.signal.addEventListener('abort', stop, { once: true });
  if (file.signal.aborted) stop();
  try {
    for (;;) {
      if (result && 'reason' in result) return result;
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > file.size) return result ?? uploadRefusal('file-large');
      refreshDeadline();
      if (result) continue;
      for (let at = 0; at < value.byteLength && !result;) {
        const count = Math.min(piece.length - fill, value.byteLength - at);
        piece.set(value.subarray(at, at + count), fill);
        fill += count;
        at += count;
        if (fill === piece.length && sent + 1 < of) await flush();
      }
    }
    if (result) return result;
    if (length !== file.size) return uploadRefusal('file-cut');
    await flush();
    while (!result) await wait();
    return result;
  } catch {
    return result ?? uploadRefusal('file-cut');
  } finally {
    cancelTimer?.();
    file.signal.removeEventListener('abort', stop);
    void reader.cancel().catch(() => {});
  }
}
