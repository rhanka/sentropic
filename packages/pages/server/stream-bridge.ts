import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Explicit Node/Fetch stream bridge for Pages (design section 3.2).
// Request and response bodies move as streams with a byte-counted queue
// strategy; nothing in this module materializes a whole body.
export const STREAM_HIGH_WATER_MARK_BYTES = 64 * 1024;

const encoder = new TextEncoder();

function chunkBytes(chunk: unknown): number {
  if (chunk instanceof Uint8Array || chunk instanceof ArrayBuffer) return chunk.byteLength;
  if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
  if (typeof chunk === 'string') return encoder.encode(chunk).byteLength;
  return 1;
}

// A web stream queue must measure bytes, not merely count chunks (design 3.2).
// The strategy is a plain shape: streams only read highWaterMark and size.
export interface ByteCountedQueuingStrategy {
  readonly highWaterMark: number;
  size(chunk: Uint8Array): number;
}

export function byteCountedQueuingStrategy(highWaterMark = STREAM_HIGH_WATER_MARK_BYTES): ByteCountedQueuingStrategy {
  return {
    highWaterMark,
    size: (chunk: Uint8Array) => chunkBytes(chunk),
  };
}

// Node 22 conversion prefetches ahead of the byte-counted strategy
// (measured 9 x 16 KiB chunks); callers budget for that read-ahead.
export function nodeToWebStream(
  source: Readable,
  highWaterMark = STREAM_HIGH_WATER_MARK_BYTES,
): ReadableStream<Uint8Array> {
  return Readable.toWeb(source, byteCountedQueuingStrategy(highWaterMark) as never) as ReadableStream<Uint8Array>;
}

export function webToNodeStream(
  source: ReadableStream<Uint8Array>,
  highWaterMark = STREAM_HIGH_WATER_MARK_BYTES,
): Readable {
  return Readable.fromWeb(source as never, { highWaterMark });
}

export interface RequestCancellation {
  readonly signal: AbortSignal;
  dispose(): void;
}

// Links client disconnects to an AbortSignal for upstream work and destroys
// the request stream so a handler iterating the body stops consuming it.
export function linkRequestCancellation(req: IncomingMessage, res: ServerResponse): RequestCancellation {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  const onResponseClose = () => {
    if (res.writableFinished) return;
    abort();
    req.destroy?.();
  };
  res.once('close', onResponseClose);
  req.once('aborted', abort);
  return {
    signal: controller.signal,
    dispose() {
      res.off('close', onResponseClose);
      req.off('aborted', abort);
    },
  };
}

// Streams a Fetch response into the Node response with backpressure.
// pipeline() destroys the web source when the client goes away, which is
// the cancellation path for upstream storage and extraction work.
export async function sendResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
  highWaterMark = STREAM_HIGH_WATER_MARK_BYTES,
): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    if (response.body) await response.body.cancel().catch(() => undefined);
    return;
  }
  for (const [name, value] of response.headers) {
    if (name !== 'set-cookie') res.setHeader(name, value);
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  if (!req.complete || response.status === 413) res.setHeader('Connection', 'close');
  res.writeHead(response.status);
  if (!response.body || req.method === 'HEAD') {
    if (response.body) await response.body.cancel().catch(() => undefined);
    res.end();
    return;
  }
  try {
    await pipeline(webToNodeStream(response.body, highWaterMark), res);
  } catch {
    // The client disconnected or the upstream cancelled; pipeline has
    // already destroyed both sides. There is no one left to report to.
    if (!res.writableEnded) res.destroy();
  }
}
