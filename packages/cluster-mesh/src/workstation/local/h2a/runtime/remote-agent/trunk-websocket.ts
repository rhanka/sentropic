/**
 * RA-3a (BRIEF §7.1): the trunk transport for `h2a remote up`.
 *
 * Node 22 ships a global `WebSocket`; the trunk protocol is binary only and
 * frames are already signed length-prefixed records, so the connector stays a
 * thin adapter: binary frames in, binary frames out, and anything else (a text
 * frame, a close, a transport error) ends the link instead of reaching the
 * protocol validator with an unexpected shape.
 *
 * The global is looked up lazily and by `string` so the package keeps its leaf
 * contract and a runtime without `WebSocket` fails with a named reason rather
 * than a `ReferenceError`.
 */

import type { TrunkConnection, TrunkConnectionHandlers, TrunkConnector } from "./trunk-client.js";

export type WebSocketLike = {
  binaryType: string;
  readyState: number;
  send(data: ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
};

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface WebSocketTrunkConnectorOptions {
  /** Injection point for tests and for a runtime without a global. */
  readonly createSocket?: WebSocketFactory;
}

const OPEN = 1;

function resolveGlobalWebSocket(): WebSocketFactory | null {
  const ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (typeof ctor !== "function") return null;
  return (url: string) => new ctor(url);
}

function toError(event: unknown): Error {
  const message = (event as { message?: unknown } | null)?.message;
  if (typeof message === "string" && message.length > 0) return new Error(message);
  return new Error("websocket-error");
}

function toBinary(payload: unknown): Uint8Array | null {
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  return null;
}

/**
 * `TrunkConnector` over a WebSocket. `open` throws `websocket-unavailable` when
 * the runtime has no `WebSocket`, so `up` can report a reason instead of
 * pretending a link exists.
 */
export function createWebSocketTrunkConnector(
  options: WebSocketTrunkConnectorOptions = {}
): TrunkConnector {
  return {
    open(endpoint: string, handlers: TrunkConnectionHandlers): TrunkConnection {
      const createSocket = options.createSocket ?? resolveGlobalWebSocket();
      if (!createSocket) {
        throw new Error("websocket-unavailable");
      }
      const socket = createSocket(endpoint);
      socket.binaryType = "arraybuffer";
      let closed = false;

      const onBinary = (event: unknown): void => {
        if (closed) return;
        const bytes = toBinary((event as { data?: unknown } | null)?.data);
        if (bytes === null) {
          // The trunk protocol carries binary records only: a text frame is a
          // protocol error, never a record to hand to the validator.
          handlers.onError(new Error("unexpected-text-frame"));
          connection.close("unexpected-text-frame");
          return;
        }
        handlers.onMessage(bytes);
      };
      const onClose = (event: unknown): void => {
        socket.removeEventListener("close", onClose);
        if (closed && (event as { wasClean?: boolean } | null)?.wasClean === false) return;
        closed = true;
        const code = (event as { code?: unknown } | null)?.code;
        handlers.onClose(typeof code === "number" && code !== 1005 ? `ws-close-${code}` : undefined);
      };
      const onError = (event: unknown): void => {
        if (closed) return;
        handlers.onError(toError(event));
      };

      socket.addEventListener("message", onBinary);
      socket.addEventListener("close", onClose);
      socket.addEventListener("error", onError);

      const connection: TrunkConnection = {
        send(frame: Uint8Array): void {
          if (closed || socket.readyState !== OPEN) return;
          socket.send(frame);
        },
        close(reason?: string): void {
          if (closed) return;
          closed = true;
          socket.removeEventListener("message", onBinary);
          // Keep just the close reply for a local expiry. The client checks
          // the connection ID before shortening this socket's hold-off.
          if (reason !== "authority-expired") socket.removeEventListener("close", onClose);
          socket.removeEventListener("error", onError);
          try {
            socket.close(1000, reason?.slice(0, 120));
          } catch {
            // A socket torn down by the peer throws here; nothing to do.
          }
        }
      };
      return connection;
    }
  };
}
