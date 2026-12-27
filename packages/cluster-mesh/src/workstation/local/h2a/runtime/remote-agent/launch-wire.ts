// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { chmod, lstat } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import type { PeerCredentials } from "../../../../lane-pilot/caller-cgroup.js";
import type { CapturePortsContext } from "./launch-context.js";

const LIMIT = 64 * 1024;
const REPLY_LIMIT = 8 * 1024 * 1024;
export const combineSignals = (signals: AbortSignal[]) =>
  (AbortSignal as typeof AbortSignal & { any(signals: AbortSignal[]): AbortSignal }).any(signals);

export async function readFrame(socket: Socket, limit = LIMIT): Promise<unknown> {
  return (await readSizedFrame(socket, limit)).value;
}

function readSizedFrame(socket: Socket, limit = LIMIT): Promise<{ value: unknown; bytes: number }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = () => {
      socket.off("data", receive);
      socket.off("close", ended);
      socket.pause();
    };
    const invalid = () => { finish(); reject(new Error("Invalid capture frame")); };
    const ended = () => invalid();
    const receive = (chunk: Buffer) => {
      size += chunk.length;
      const delimiter = chunk.indexOf(10);
      if (size > limit || (delimiter >= 0 && delimiter !== chunk.length - 1)) return invalid();
      chunks.push(chunk);
      if (delimiter < 0) return;
      finish();
      try {
        resolve({ value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))), bytes: size });
      }
      catch { reject(new Error("Invalid capture frame")); }
    };
    socket.on("data", receive);
    socket.once("close", ended);
    socket.resume();
  });
}

export const frame = (value: unknown) => JSON.stringify(value) + "\n";

export async function listenCapture<T = undefined>(context: CapturePortsContext, path: string, generation: string,
  handle: (request: unknown, peer: PeerCredentials, signal: AbortSignal, bytes: number, admission?: T) => Promise<unknown>,
  admit?: (signal: AbortSignal) => Promise<T>) {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    if (sockets.size >= 16) { socket.destroy(); return; }
    sockets.add(socket);
    const lifetime = new AbortController();
    const deadline = setTimeout(() => socket.destroy(), 2000);
    socket.once("close", () => { clearTimeout(deadline); sockets.delete(socket); lifetime.abort(); });
    void (async () => {
      const peer = context.peerCredentials(socket);
      if (!peer || peer.uid !== process.getuid?.() || !Number.isSafeInteger(peer.pid) || peer.pid <= 1) return;
      // Bind this connection before the observer can supply a valid frame.
      const admission = await admit?.(lifetime.signal);
      if (lifetime.signal.aborted) return;
      const challenge = randomUUID();
      const incoming = readSizedFrame(socket);
      socket.write(frame({ v: 2, generation, challenge, ...(admit && { content: !!admission }) }));
      const { value, bytes } = await incoming;
      const request = value as { generation?: unknown; challenge?: unknown; v?: unknown } | null;
      if (request?.v !== 2 || request.generation !== generation || request.challenge !== challenge) return;
      const result = frame(await handle(request, peer, lifetime.signal, bytes, admission) ?? null);
      if (Buffer.byteLength(result) <= REPLY_LIMIT && !lifetime.signal.aborted) {
        socket.end(result, () => socket.destroy());
      }
    })().catch(() => {}).finally(() => { if (!socket.writableEnded) socket.destroy(); });
  });
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  server.on("error", () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolve(); });
    });
    await chmod(path, 0o600);
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}

export async function requestCapture(context: CapturePortsContext, path: string, generation: string, pid: number,
  request: object, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const stat = await lstat(path);
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) return null;
  const socket = createConnection({ path, signal });
  socket.on("error", () => socket.destroy());
  socket.setTimeout(2000, () => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("close", () => reject(new Error("Capture endpoint closed")));
    });
    const peer = context.peerCredentials(socket);
    if (!peer || peer.pid !== pid || peer.uid !== process.getuid?.()) return null;
    const hello = await readFrame(socket) as { v?: unknown; generation?: unknown; challenge?: unknown } | null;
    if (hello?.v !== 2 || hello.generation !== generation || typeof hello.challenge !== "string") return null;
    const reply = readFrame(socket, REPLY_LIMIT);
    socket.write(frame({ ...request, ...hello }));
    return await reply;
  } finally { socket.destroy(); }
}
