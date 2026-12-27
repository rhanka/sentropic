// SPDX-License-Identifier: Apache-2.0

import { lstat, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, isAbsolute } from 'node:path';

export async function send(tool, witness) {
  const path = process.env.SENTROPIC_CAPTURE_SOCKET;
  const generation = process.env.SENTROPIC_CAPTURE_GENERATION;
  if (!path || !generation || !isAbsolute(path)) return;
  const directory = dirname(path);
  try {
    const [parent, endpoint, canonical] = await Promise.all([lstat(directory), lstat(path), realpath(directory)]);
    const uid = process.getuid?.();
    if (canonical !== directory || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) ||
        !endpoint.isSocket() || endpoint.uid !== uid || (endpoint.mode & 0o077)) return;
  } catch { return; }
  return new Promise(resolve => {
    const socket = createConnection({ path });
    const finish = () => { socket.destroy(); resolve(); };
    const timer = setTimeout(finish, 750);
    socket.once('close', () => { clearTimeout(timer); resolve(); });
    socket.once('error', finish);
    let hello = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      hello += chunk;
      if (hello.length > 256) return finish();
      if (!hello.endsWith('\n')) return;
      try {
        const challenge = JSON.parse(hello);
        if (challenge.v !== 2 || challenge.generation !== generation ||
            !/^[a-f0-9-]{36}$/.test(challenge.challenge)) return finish();
        const message = { v: 2, generation, challenge: challenge.challenge, tool, witness };
        let frame = JSON.stringify(message) + '\n';
        if (Buffer.byteLength(frame) > 65536) {
          if (tool !== 'muse') return finish();
          const { session_id, cwd, hook_event_name, agent_id, agent_type } = witness;
          frame = JSON.stringify({ ...message,
            witness: { session_id, cwd, hook_event_name, agent_id, agent_type, capture_gap: true } }) + '\n';
          if (Buffer.byteLength(frame) > 65536) return finish();
        }
        socket.removeAllListeners('data');
        socket.write(frame);
      } catch { finish(); }
    });
  });
}

export async function forward(tool, fields) {
  try {
    if (!process.env.SENTROPIC_CAPTURE_SOCKET) return;
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65536) {
        // The bounded stdin prefix cannot establish the event's full identity.
        return;
      }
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
