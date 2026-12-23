import { setTimeout as delay } from "node:timers/promises";

/** Chrome's wire payloads are checked at the call sites that consume them. */
export type CdpData = Record<string, any>;
export type CdpEvent = { method: string; params: CdpData; sessionId?: string };

const timeoutMs = 5_000;
const maxMessageBytes = 20 * 1024 * 1024;

export class BrowserError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const unavailable = () => new BrowserError("browser_disconnected", "Browser connection lost. Observe a fresh tab before retrying.");

export class BrowserConnection {
  private readonly pending = new Map<number, {
    resolve(data: CdpData): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
  }>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;
  private nextId = 0;
  private closed = false;

  private constructor(private readonly socket: WebSocket, onEvent: (event: CdpEvent) => void, onClose: () => void) {
    socket.addEventListener("close", () => {
      this.closed = true;
      for (const { timer, reject } of this.pending.values()) {
        clearTimeout(timer);
        reject(unavailable());
      }
      this.pending.clear();
      onClose();
    }, { once: true });
    socket.addEventListener("message", ({ data }) => {
      if (typeof data !== "string" || Buffer.byteLength(data) > maxMessageBytes) {
        this.close();
        return;
      }
      let frame;
      try {
        frame = JSON.parse(data);
        if (!frame || typeof frame !== "object") throw unavailable();
        if (frame.id === undefined) {
          if (typeof frame.method === "string") onEvent({ ...frame, params: frame.params ?? {} });
          return;
        }
      } catch {
        this.close();
        return;
      }
      const waiter = this.pending.get(frame.id);
      if (!waiter) return;
      this.pending.delete(frame.id);
      clearTimeout(waiter.timer);
      if (frame.error) waiter.reject(new BrowserError("browser_command_failed", "Chromium refused the browser command."));
      else waiter.resolve(frame.result ?? {});
    });
    socket.addEventListener("error", () => this.close());
  }

  static async open(endpoint: URL, onEvent: (event: CdpEvent) => void, onClose: () => void): Promise<BrowserConnection> {
    const response = await fetch(new URL("/json/version", endpoint), { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw unavailable();
    const { webSocketDebuggerUrl } = await response.json() as { webSocketDebuggerUrl: string };
    const url = new URL(webSocketDebuggerUrl);
    if (url.protocol !== "ws:" || url.host !== endpoint.host || !/^\/devtools\/browser\/[\w-]+$/.test(url.pathname) ||
        url.username || url.password || url.search || url.hash) throw unavailable();
    const socket = new WebSocket(url);
    const connection = new BrowserConnection(socket, onEvent, onClose);
    const clock = new AbortController();
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          socket.addEventListener("open", () => resolve(), { once: true });
          socket.addEventListener("close", () => reject(unavailable()), { once: true });
        }),
        delay(timeoutMs, undefined, { signal: clock.signal }).then(() => { throw unavailable(); })
      ]);
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    } finally {
      clock.abort();
    }
  }

  get disconnected(): boolean { return this.closed; }

  close(): void {
    this.closed = true;
    this.socket.close();
  }

  async send(method: string, params: CdpData = {}, sessionId?: string): Promise<CdpData> {
    // Each caller submits at most one command at a time. Grant queued slots in arrival order.
    if (this.active < 8) this.active++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try {
      if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw unavailable();
      const id = ++this.nextId;
      return await new Promise<CdpData>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new BrowserError("browser_outcome_unknown", "Browser command timed out. Observe the tab before retrying."));
        }, timeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        try {
          this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        } catch {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(unavailable());
        }
      });
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}
