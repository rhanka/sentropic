/** Optional command hook. Failure is silent and never blocks conversation capture. */
import { lstat } from 'node:fs/promises';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';
import { DISPLAY_LIMIT, parseDisplay, privateDirectory } from './display.js';

export async function forwardDisplay(path: string, input: AsyncIterable<Buffer>): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of input) {
      bytes += chunk.length;
      if (bytes > DISPLAY_LIMIT) return;
      chunks.push(chunk);
    }
    const display = parseDisplay(Buffer.concat(chunks).toString('utf8'));
    if (!display || !await privateDirectory(path)) return;
    const info = await lstat(path);
    if (!info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) return;
    const socket = connect(path);
    socket.once('connect', () => socket.end(JSON.stringify(display)));
    socket.setTimeout(100, () => socket.destroy());
    socket.on('error', () => socket.destroy());
  } catch { /* Finished transcript blocks still arrive. */ }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.env.SENTROPIC_MESSAGE_DISPLAY_SOCKET;
  if (path) void forwardDisplay(path, process.stdin);
}
