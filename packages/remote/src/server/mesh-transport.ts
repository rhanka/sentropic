import type { BrowserFrame, BrokerSocket } from '../broker/protocol.ts';

// Transport adapters for the peers the cluster-mesh upgrade bridge hands over.
// They own the backpressure accounting and they report transport failures
// instead of swallowing them: a write the peer rejects surfaces on `flush()`,
// so a broker that flushes before accounting a record never reports success
// over a failed write.

/** The part of a WebSocket peer the transports depend on. */
export interface MeshTransportPeer {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(data: string, callback: (error?: Error) => void): void;
  send(data: Uint8Array, options: { readonly binary: true }, callback: (error?: Error) => void): void;
  close(code: number): void;
}

export interface MeshTransportOptions {
  readonly peer: MeshTransportPeer;
  /** Hard cap: beyond it the peer is closed instead of buffering without bound. */
  readonly maxBufferedBytes: number;
}

export interface TrunkTransport {
  write(bytes: Uint8Array): boolean;
  flush(): Promise<void>;
  close(code?: number): void;
}

interface Writer {
  write(emit: (callback: (error?: Error) => void) => void, bytes: number): boolean;
  flush(): Promise<void>;
}

function createWriter(options: MeshTransportOptions): Writer {
  const { peer } = options;
  const inflight = new Set<Promise<void>>();
  let failure: Error | undefined;

  // A write is refused only when the peer is gone or its queue passed the hard
  // cap: pressure is reported, never turned into silent frame loss below it.
  function accepts(bytes: number): boolean {
    if (peer.readyState !== peer.OPEN) return false;
    if (peer.bufferedAmount + bytes <= options.maxBufferedBytes) return true;
    peer.close(1009);
    return false;
  }

  function write(emit: (callback: (error?: Error) => void) => void, bytes: number): boolean {
    if (!accepts(bytes)) return false;
    const pending = new Promise<void>((resolve, reject) => {
      try {
        emit((error) => {
          if (!error) {
            resolve();
            return;
          }
          failure ??= error;
          reject(error);
        });
      } catch (error) {
        // A synchronous send exception never reaches the callback, so latch
        // it here: every later flush must keep failing (M2, round 2).
        const failureError = error instanceof Error ? error : new Error(String(error));
        failure ??= failureError;
        reject(failureError);
      }
    }).finally(() => { inflight.delete(pending); });
    // The caller learns about the failure from `flush()`; the write itself must
    // not surface as an unhandled rejection.
    pending.catch(() => undefined);
    inflight.add(pending);
    return true;
  }

  async function flush(): Promise<void> {
    const settled = await Promise.allSettled([...inflight]);
    for (const result of settled) {
      if (result.status === 'rejected') {
        throw result.reason instanceof Error ? result.reason : new Error(String(result.reason));
      }
    }
    // A failed write stays reported until the caller tears the transport down:
    // flush never claims success after a write the peer refused.
    if (failure) throw failure;
  }

  return { write, flush };
}

/** The browser channel the broker writes frames to. */
export function createBrowserTransport(options: MeshTransportOptions): BrokerSocket<BrowserFrame> {
  const writer = createWriter(options);
  return {
    write(frame) {
      const encoded = JSON.stringify(frame);
      return writer.write((callback) => { options.peer.send(encoded, callback); }, Buffer.byteLength(encoded));
    },
    flush: () => writer.flush(),
    close(reason) {
      const code = reason === 'draining' ? 1001 : reason === 'protocol-error' ? 1008 : 1000;
      options.peer.close(code);
    },
  };
}

/** The trunk link the static trunk adapter writes frames to. */
export function createTrunkTransport(options: MeshTransportOptions): TrunkTransport {
  const writer = createWriter(options);
  return {
    write(bytes) {
      return writer.write(
        (callback) => { options.peer.send(bytes, { binary: true }, callback); },
        bytes.byteLength,
      );
    },
    flush: () => writer.flush(),
    close: (code = 1000) => { options.peer.close(code); },
  };
}
