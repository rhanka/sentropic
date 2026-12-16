import type { BrowserFrame, BrowserRecord } from '../../broker/protocol.ts';
import { windowBytes, windowRecords } from '../../broker/flow.ts';

export const AUTH_CLOSE_CODES: ReadonlySet<number> = new Set([1008, 4001, 4401, 4403]);

export interface BrowserCloseInfo {
  readonly code?: number;
  readonly reason?: string;
}

export interface BrowserHandlers {
  open(): void;
  frame(frame: BrowserFrame, wireBytes: number): void;
  close(info?: BrowserCloseInfo): void;
}

export interface BrowserTransport {
  send(record: BrowserRecord): boolean;
  close(): void;
}

export type ConnectBrowser = (handlers: BrowserHandlers) => BrowserTransport;

// The upgrade authenticates with the current same-origin session cookie.
export const connectBrowser: ConnectBrowser = (handlers) => {
  const url = new URL('/ws/v1', window.location.href);
  if (url.protocol !== 'https:') throw new Error('Remote requires HTTPS');
  url.protocol = 'wss:';
  const socket = new WebSocket(url);
  let sent = 0;
  let received = 0;
  const encoder = new TextEncoder();
  socket.addEventListener('open', handlers.open);
  socket.addEventListener('close', (event) => handlers.close({ code: event.code, reason: event.reason }));
  socket.addEventListener('message', ({ data }) => {
    if (typeof data !== 'string' || data.length > 32 * 1024) return socket.close(1002);
    let frame: BrowserFrame;
    try { frame = JSON.parse(data); } catch { return socket.close(1002); }
    // Connection-scoped frames (conn.state, ctl.recover.state) carry channel 0.
    const connectionScoped = frame?.t === 'conn.state' || frame?.t === 'ctl.recover.state';
    if (frame?.v !== 1 || frame.s !== received + 1 || !Number.isSafeInteger(frame.ch) ||
      (frame.ch < 1 && !(frame.ch === 0 && connectionScoped))) {
      return socket.close(1002);
    }
    received = frame.s;
    handlers.frame(frame, encoder.encode(data).length);
  });
  return {
    send(record) {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > windowBytes) return false;
      try {
        socket.send(JSON.stringify({ ...record, v: 1, s: sent + 1 }));
        sent++;
        return true;
      } catch {
        return false;
      }
    },
    close() { socket.close(); },
  };
};

export function receiveWindow(ch: number, send: BrowserTransport['send']) {
  let seq = 0;
  let bytes = 0;
  const grant = () => send({
    t: 'credit', ch, receivedThroughSeq: seq, receivedThroughBytes: bytes,
    sendLimitSeq: seq + windowRecords, sendLimitBytes: bytes + windowBytes,
  });
  return {
    grant,
    consumed(count: number) {
      seq++;
      bytes += count;
      grant();
    },
  };
}
