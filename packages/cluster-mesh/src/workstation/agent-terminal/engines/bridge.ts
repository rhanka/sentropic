import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { HandResult } from '../types.js';
import type { Turn } from './turn.js';

// The private MCP process has no hands. Forward stdio to the one stp that launched its parent.
const RELAY = `
const socket = require('node:net').connect(process.env.STP_SOCKET);
socket.on('error', () => process.exit(1)).on('close', () => process.exit());
socket.write(JSON.stringify([process.ppid, process.env.STP_NONCE]) + '\\n');
process.stdin.pipe(socket).pipe(process.stdout);
`;

export function frames(stream: Readable, receive: (message: unknown) => void, fail: (error: Error) => void) {
  let buffer = '';
  stream.setEncoding('utf8').on('error', fail).on('data', (chunk: string) => {
    try {
      buffer += chunk;
      if (buffer.length > 2 ** 21) throw new Error('Frame too large');
      for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (line.trim()) receive(JSON.parse(line));
      }
    } catch { fail(new Error('Unreadable program or tool event.')); }
  }).on('end', () => { if (buffer.trim()) fail(new Error('Incomplete program or tool event.')); });
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Empty counters and disabled features occur in idle status reports from both programs.
export function activity(value: unknown, flags = true): boolean {
  if (record(value)) return Object.values(value).some(field => activity(field, flags));
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return !/^(?:disabled)?$/i.test(value.trim());
  return (flags && value === true) || (typeof value === 'number' && value > 0);
}

/** Serialize approvals and journal writes even when the program pipelines requests. */
export function toolQueue(turn: Turn, signal: AbortSignal, fail: (error: Error) => void) {
  let queue = Promise.resolve(), count = 0, pending = 0, admitted = false;
  return {
    admit() { admitted = true; },
    call(name: unknown, args: unknown, reply: (result: HandResult) => void) {
      if (!admitted) return fail(new Error('The program tried to use a tool outside its verified turn.'));
      if (typeof name !== 'string' || !turn.tools.some(tool => tool.name === name))
        return fail(new Error('Unknown tool. Ask the model to use only the tools listed by stp.'));
      if (!record(args)) return fail(new Error('The program sent invalid tool arguments.'));
      if (++count >= turn.maxRounds) return fail(new Error('Tool limit reached.'));
      pending++;
      queue = queue.then(async () => {
        if (signal.aborted || !admitted) return;
        const result = await turn.invoke(name, args, signal);
        if (!signal.aborted && admitted) reply(result);
      }).catch(fail).finally(() => { pending--; });
    },
    revoke() {
      admitted = false;
      if (pending && !signal.aborted) fail(new Error('The program ended during a tool call.'));
    },
    drain: () => queue,
  };
}

/** One private socket, one relay, one turn. The repository is bound by the host's hand closures. */
export async function openBridge(dir: string, turn: Turn, signal: AbortSignal, fail: (error: Error) => void) {
  const path = join(dir, 'rpc'), config = join(dir, 'mcp.json'), nonce = randomBytes(32).toString('hex');
  const stp = { type: 'stdio', command: process.execPath, args: ['-e', RELAY], env: { STP_SOCKET: path, STP_NONCE: nonce } };
  writeFileSync(config, JSON.stringify({ mcpServers: { stp } }), { flag: 'wx', mode: 0o600 });
  const seen = new Set<string | number>(), sockets = new Set<Socket>();
  let child: number | undefined, peer: Socket | undefined, listed = false, initialized = false;
  let closed = false;
  const tools = toolQueue(turn, signal, fail);
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const refuse = (reason: string) => fail(new Error(reason));
    frames(socket, message => {
      if (signal.aborted || closed) return socket.destroy();
      if (socket !== peer) {
        if (peer || !child || !Array.isArray(message) || message[0] !== child || message[1] !== nonce) return socket.destroy();
        peer = socket;
        return;
      }
      if (!record(message) || message.jsonrpc !== '2.0') return refuse('Invalid tool request.');
      const { method, id, params } = message;
      if (typeof method !== 'string') return refuse('The program sent a request without a method.');
      if (id === undefined && method !== 'tools/call') return;
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) return refuse('Missing tool request id.');
      const send = (body: object) => {
        if (!signal.aborted && !closed) socket.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
      };
      // Discovery can precede initialize. Unsupported requests do not change the handshake.
      if (!['initialize', 'ping', 'tools/list', 'tools/call'].includes(method))
        return send({ error: { code: -32601, message: 'Method not found' } });
      const key = id as number | string;
      if (seen.has(key)) return refuse('Repeated tool request.');
      seen.add(key);
      const reply = (result: object) => send({ result });
      if (method === 'ping') return reply({});
      if (method === 'initialize' && !initialized && record(params)) {
        initialized = true;
        return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stp', version: '1' } });
      }
      if (method === 'initialize') return refuse('The program sent a duplicate or invalid startup request.');
      if (!initialized) return refuse('The program requested tools before introducing itself to stp.');
      if (method === 'tools/list') {
        listed = true;
        return reply({ tools: turn.tools });
      }
      if (!record(params)) return refuse('The program sent a tool request without arguments.');
      const { name, arguments: args = {} } = params;
      tools.call(name, args, result => reply({ content: [{ type: 'text', text: result.text }], isError: result.status !== 'ok' }));
    }, fail);
  });
  server.listen(path);
  try { await once(server, 'listening'); } catch (error) { server.close(); throw error; }
  server.on('error', fail);
  return {
    config,
    bind(pid: number | undefined) { child = pid; },
    admit() {
      if (!listed || peer?.destroyed) throw new Error('The program did not connect to stp and list its tools.');
      tools.admit();
    },
    revoke: tools.revoke,
    async close() {
      closed = true;
      for (const socket of sockets) socket.destroy();
      await Promise.all([tools.drain(), new Promise<void>(resolve => server.close(() => resolve()))]);
    },
  };
}
