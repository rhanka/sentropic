import { basename } from 'node:path';
import { findProgram } from '../../local/module-process.js';
import { ownEnvironment, type Env } from '../models/h2a.js';
import { TEXTS } from '../terminal/texts.js';
import type { MessageClient, PeerMessage, PeerSession } from '../types.js';
import { MessageProblem, openBridge, type Bridge } from './bridge.js';

export interface Messages extends MessageClient {
  /** Name under which the other sessions reach this one, or null before the first answer. */
  name(): string | null;
  close(): Promise<void>;
}
export interface MessagesOptions {
  readonly folder: string;
  readonly env?: Env;
  readonly open?: () => Bridge;
}

const CALL_MS = 10_000, IDENTITY_MS = 20_000, POLL_MS = 250, REST_MS = 5_000, SHOWN_LIMIT = 1000;
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});
const list = (value: unknown): readonly Record<string, unknown>[] => (Array.isArray(value) ? value.map(record) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Messages between the sessions of the workstation, through the h2a that is installed. The child starts at the first
 * need. When it ends, the call says so, and the next call starts another one; no call is sent twice by itself.
 */
export function createMessages(options: MessagesOptions): Messages {
  const env = options.env ?? process.env;
  // Without `ownEnvironment`, a session started from another one would speak in its name.
  const open = options.open ?? ((): Bridge => {
    const command = findProgram('h2a', env.PATH);
    if (!command) throw new MessageProblem(TEXTS.messagesWithoutH2a);
    const label = basename(options.folder).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'folder';
    return openBridge({ command, args: ['mcp-serve', '--host', 'stp', '--auto-open', '--name', `stp-${label}`], cwd: options.folder, env: ownEnvironment(env) });
  });
  let bridge: Bridge | null = null, opening: Promise<{ bridge: Bridge; instance: string }> | null = null;
  let instance: string | null = null, failedAt = -Infinity, failure = '', closed = false;
  const seen = new Set<string>();

  async function identify(mine: Bridge): Promise<string> {
    for (const limit = Date.now() + IDENTITY_MS; ; ) {
      const status = await mine.call('h2a_identity_status', {}, CALL_MS);
      if (status.state === 'identity_ready' && typeof status.instance === 'string') return status.instance;
      if (status.state === 'identity_failed' || Date.now() > limit) throw new MessageProblem(TEXTS.messagesNoIdentity);
      await new Promise((done) => { setTimeout(done, POLL_MS); });
    }
  }

  /** Forgets a child that does not answer any more. */
  function drop(error: unknown): MessageProblem {
    const problem = error instanceof MessageProblem ? error : new MessageProblem(TEXTS.messagesNotStarted);
    failedAt = Date.now();
    failure = problem.message;
    void bridge?.close();
    bridge = opening = null;
    return problem;
  }

  function connect(): Promise<{ bridge: Bridge; instance: string }> {
    if (closed) return Promise.reject(new MessageProblem(TEXTS.messagesEnded));
    // The status line asks often: a service that just failed is left alone for a moment.
    if (!opening && Date.now() - failedAt < REST_MS) return Promise.reject(new MessageProblem(failure));
    return opening ??= (async () => {
      try {
        const mine = bridge = open();
        return { bridge: mine, instance: instance = await identify(mine) };
      } catch (error) { throw drop(error); }
    })();
  }

  async function call(tool: string, args: (instance: string) => object): Promise<Record<string, unknown>> {
    const { bridge: mine, instance: me } = await connect();
    try { return await mine.call(tool, args(me), CALL_MS); } catch (error) {
      // A refusal, such as an unknown name, comes from a child that still works.
      if (await mine.call('h2a_identity_status', {}, 2_000).then(() => true, () => false)) throw error;
      throw bridge === mine ? drop(error) : error;
    }
  }

  async function unread(): Promise<readonly PeerMessage[]> {
    const { envelopes } = await call('h2a_inbox', (me) => ({ action: 'read', instance: me }));
    return list(envelopes).flatMap((envelope): PeerMessage[] => {
      const id = text(envelope.id), body = record(envelope.body);
      if (!id || seen.has(id)) return [];
      return [{ id, from: text(record(envelope.actor).instance) || TEXTS.unknownSender, at: text(envelope.createdAt),
        text: text(body.text) || TEXTS.messageWithoutText(text(envelope.type)) }];
    }).slice(0, SHOWN_LIMIT);
  }

  return {
    name: () => instance,
    async count() { return (await unread()).length; },
    // The messages stay in the box of h2a: what was read is remembered here, for this session only.
    async read() {
      const messages = [...await unread()];
      for (const { id } of messages) seen.add(id);
      return messages;
    },
    async send(to, message) { await call('h2a_send', () => ({ to, message })); },
    async sessions() {
      const { sessions } = await call('h2a_discover_sessions', () => ({}));
      return list(sessions).flatMap((entry): PeerSession[] => {
        const name = text(entry.instance);
        return !name || name === instance ? [] : [{ name, cli: text(entry.host) || name.split(':')[0]!, folder: text(record(entry.workspace).path) || null }];
      });
    },
    async close() { closed = true; await bridge?.close(); bridge = opening = null; },
  };
}
