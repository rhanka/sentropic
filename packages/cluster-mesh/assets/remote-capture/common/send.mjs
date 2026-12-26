import { lstat, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, isAbsolute } from 'node:path';

export async function send(tool, witness) {
  const path = process.env.SENTROPIC_CAPTURE_SOCKET;
  if (!path || !isAbsolute(path)) return;
  const directory = dirname(path);
  try {
    const [parent, endpoint, canonical] = await Promise.all([lstat(directory), lstat(path), realpath(directory)]);
    const uid = process.getuid?.();
    if (canonical !== directory || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) ||
        !endpoint.isSocket() || endpoint.uid !== uid || (endpoint.mode & 0o077)) return;
  } catch { return; }
  const frame = JSON.stringify({ v: 1, tool, pid: process.pid, witness }) + '\n';
  if (Buffer.byteLength(frame) > 65536) return;
  return new Promise(resolve => {
    const socket = createConnection({ path });
    const finish = () => { socket.destroy(); resolve(); };
    const timer = setTimeout(finish, 250);
    socket.once('close', () => { clearTimeout(timer); resolve(); });
    socket.once('error', finish);
    socket.once('connect', () => socket.end(frame));
  });
}

export async function forward(tool, fields) {
  try {
    if (!process.env.SENTROPIC_CAPTURE_SOCKET) return;
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65536) return;
      chunks.push(chunk);
    }
    const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    await send(tool, Object.fromEntries(fields.filter(key => Object.hasOwn(event, key))
      .map(key => [key, event[key]])));
  } catch {
    // Observers do not affect the CLI's output, decisions or execution.
  } finally {
    process.stdout.write('{}\n');
  }
}
