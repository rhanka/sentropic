// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { TEXTS } from '../terminal/texts.js';

/** A cause written for the owner. */
export class MessageProblem extends Error {}
/** Local proof that this request never reached stdin. Never inferred from a server error. */
export class NotWritten extends MessageProblem {}
export interface Bridge {
  /** One tool of h2a. Gives its JSON answer. */
  call(tool: string, args: object, timeoutMs: number): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}
export interface BridgeOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

const LINE_LIMIT = 4 * 1024 * 1024, CLOSE_MS = 1_500;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `h2a mcp-serve` as a child: one JSON-RPC message per line. It ends when its input closes, so also when stp is killed. */
export function openBridge(options: BridgeOptions): Bridge {
  const waiting = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
  let last = 0, over: string | null = null;
  const child: ChildProcess = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  const fail = (why: string): void => {
    over ??= why;
    for (const { reject } of waiting.values()) reject(new MessageProblem(why));
    waiting.clear();
  };
  const ended = new Promise<void>((done) => {
    child.once('error', () => { fail(TEXTS.messagesNotStarted); done(); });
    child.once('exit', () => { fail(TEXTS.messagesEnded); done(); });
  });
  child.stdin!.on('error', () => fail(TEXTS.messagesEnded));
  createInterface({ input: child.stdout! }).on('line', (line) => {
    if (line.length > LINE_LIMIT) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; }
    // Notifications and requests of the server are not used: stp asks when the owner needs an answer.
    if (!isObject(message) || typeof message.id !== 'number' || 'method' in message) return;
    const request = waiting.get(message.id);
    waiting.delete(message.id);
    if (isObject(message.result)) request?.resolve(message.result);
    else request?.reject(new MessageProblem(isObject(message.error) ? String(message.error.message) : TEXTS.messagesUnreadable));
  });

  function request(method: string, params: object, timeoutMs: number): Promise<Record<string, unknown>> {
    if (over) return Promise.reject(new NotWritten(over));
    const id = last += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new MessageProblem(TEXTS.messagesLate(timeoutMs))); }, timeoutMs);
      const settle = <T>(then: (value: T) => void) => (value: T): void => { clearTimeout(timer); then(value); };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  const ready = request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stp', version: '1' } }, 15_000)
    .then(() => { child.stdin!.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); });
  ready.catch(() => { /* told by the first call */ });

  return {
    async call(tool, args, timeoutMs) {
      await ready;
      const { content, isError } = await request('tools/call', { name: tool, arguments: args }, timeoutMs);
      let answer: unknown;
      try { answer = JSON.parse(String((content as { text?: unknown }[])[0]?.text)); } catch { throw new MessageProblem(TEXTS.messagesUnreadable); }
      if (!isObject(answer)) throw new MessageProblem(TEXTS.messagesUnreadable);
      if (isError === true || typeof answer.error === 'string') throw new MessageProblem(String(answer.error ?? answer.message ?? TEXTS.messagesUnreadable));
      return answer;
    },
    async close() {
      child.stdin!.end();
      const timer = setTimeout(() => child.kill('SIGTERM'), CLOSE_MS);
      await ended;
      clearTimeout(timer);
    },
  };
}
