import { chmod, lstat, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute } from 'node:path';
import { visibleText } from './claude-record.js';

export const DISPLAY_LIMIT = 65_536;

export interface DisplayText {
  hook_event_name: 'MessageDisplay';
  session_id: string;
  transcript_path: string;
  cwd: string;
  message_id: string;
  role: 'assistant';
  type: 'text';
  text: string;
}

const fields = new Set(['hook_event_name', 'session_id', 'transcript_path', 'cwd', 'message_id', 'role', 'type', 'text']);

/** A single cumulative assistant text prefix. No arbitrary hook event forwarding. */
export function parseDisplay(raw: string): DisplayText | null {
  if (Buffer.byteLength(raw) > DISPLAY_LIMIT) return null;
  try {
    const data = JSON.parse(raw);
    if (data.hook_event_name !== 'MessageDisplay' || data.role !== 'assistant' || data.type !== 'text' ||
        Object.keys(data).some(key => !fields.has(key)) ||
        typeof data.session_id !== 'string' || !data.session_id ||
        typeof data.message_id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(data.message_id) ||
        !isAbsolute(data.transcript_path) || !isAbsolute(data.cwd) ||
        typeof data.text !== 'string' || !data.text || /[\ud800-\udfff]/u.test(data.text) ||
        visibleText(data.text) !== data.text) return null;
    return data as DisplayText;
  } catch { return null; }
}

export async function privateDirectory(path: string): Promise<boolean> {
  if (!isAbsolute(path) || Buffer.byteLength(path) > 100) return false;
  const dir = dirname(path);
  const info = await lstat(dir);
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700 &&
    await realpath(dir) === dir;
}

/** Opt in with an explicit pathname. Never replace an existing socket or file. */
export function listenForDisplay(path: string, receive: (message: DisplayText) => void): () => void {
  let stopped = false;
  let ready = false;
  const server = createServer(socket => {
    if (!ready || stopped) return socket.destroy();
    let bytes = 0;
    const chunks: Buffer[] = [];
    socket.on('error', () => undefined);
    socket.setTimeout(500, () => socket.destroy());
    socket.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > DISPLAY_LIMIT) socket.destroy();
      else chunks.push(chunk);
    });
    socket.on('end', () => {
      if (stopped || bytes > DISPLAY_LIMIT) return;
      const display = parseDisplay(Buffer.concat(chunks).toString('utf8'));
      if (display) receive(display);
    });
  });
  server.maxConnections = 8;
  const stop = () => {
    stopped = true;
    if (server.listening) server.close();
  };
  server.on('error', stop);
  void privateDirectory(path).then(safe => {
    if (!safe || stopped) return;
    server.listen(path, () => {
      if (stopped) return stop();
      void chmod(path, 0o600).then(() => { ready = true; }, stop);
    }).unref();
  }).catch(stop);
  return stop;
}
