import { basename } from 'node:path';
import { findProgram } from '../../local/module-process.js';
import { ownEnvironment, type Env } from '../models/h2a.js';
import { TEXTS } from '../terminal/texts.js';
import type { MessageClient, PeerMessage, PeerSession, Seat } from '../types.js';
import { MessageProblem, openBridge, type Bridge } from './bridge.js';
import { createVerify, type Verify } from './verify.js';

export interface Messages extends MessageClient {
  /** Name under which the other sessions reach this one, or null before the first answer. */
  name(): string | null;
  close(): Promise<void>;
}
export interface MessagesOptions {
  readonly folder: string;
  readonly env?: Env;
  /** For a conductor: its name in the lists of h2a, and the pane of h2a where it runs, if any. */
  readonly conductor?: { readonly name: string | null };
  readonly open?: () => Bridge;
  readonly verify?: Verify;
}

const CALL_MS = 10_000, IDENTITY_MS = 20_000, POLL_MS = 250, REST_MS = 5_000, SHOWN_LIMIT = 1000;
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});
const list = (value: unknown): readonly Record<string, unknown>[] => (Array.isArray(value) ? value.map(record) : []);
/** Ties the session to its pane, so that h2a shows both as one. */
const paneOf = (env: Env): NodeJS.ProcessEnv => (env.H2A_NATIVE_PTY_SESSION ? { H2A_NATIVE_PTY_SESSION: env.H2A_NATIVE_PTY_SESSION,
  ...(env.H2A_SESSION_CLASS && { H2A_SESSION_CLASS: env.H2A_SESSION_CLASS }), H2A_NATIVE_PRESENCE_PID: String(process.pid) } : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Messages between the sessions of the workstation, through the h2a that is installed. The child starts at the first
 * need. When it ends, the call says so, and the next call starts another one; no call is sent twice by itself.
 */
export function createMessages(options: MessagesOptions): Messages {
  const env = options.env ?? process.env, { conductor } = options, verify = options.verify ?? createVerify(env);
  // Without `ownEnvironment`, a session started from another one would speak in its name.
  const open = options.open ?? ((): Bridge => {
    const command = findProgram('h2a', env.PATH);
    if (!command) throw new MessageProblem(TEXTS.messagesWithoutH2a);
    const label = basename(options.folder).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'folder';
    const name = conductor ? conductor.name ?? `${label}-stp` : `stp-${label}`;
    return openBridge({ command, args: ['mcp-serve', '--host', 'stp', '--auto-open', '--name', name], cwd: options.folder,
      env: { ...ownEnvironment(env), ...(conductor && paneOf(env)) } });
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

  async function unread(box?: string): Promise<readonly Record<string, unknown>[]> {
    const { envelopes } = await call('h2a_inbox', (me) => ({ action: 'read', instance: box ?? me }));
    return list(envelopes).filter(({ id }) => text(id) && !seen.has(text(id))).slice(0, SHOWN_LIMIT);
  }
  async function shown(envelope: Record<string, unknown>, box: string): Promise<PeerMessage> {
    const from = text(record(envelope.actor).instance);
    return { id: text(envelope.id), from: from || TEXTS.unknownSender, at: text(envelope.createdAt),
      text: text(record(envelope.body).text) || TEXTS.messageWithoutText(text(envelope.type)), verified: from !== '' && await verify(envelope, from, box) };
  }

  return {
    name: () => instance,
    async count() { return (await unread()).length; },
    // The messages stay in the box of h2a: what was read is remembered here, for this session only.
    async read(earlier = []) {
      const found = (await unread()).map((envelope) => [envelope, instance!] as const);
      for (const { instance: box, since } of earlier) {
        // h2a forgets an old address after a while. The present box counts more.
        const old = box === instance ? [] : await unread(box).catch(() => []);
        found.unshift(...old.filter(({ createdAt }) => Date.parse(text(createdAt)) >= since).map((envelope) => [envelope, box] as const));
      }
      const messages = await Promise.all(found.map(([envelope, box]) => shown(envelope, box)));
      for (const { id } of messages) seen.add(id);
      return messages;
    },
    async seat(): Promise<Seat> {
      const { conductor: holder, expiresAt, reason } = await call('h2a_conductor', () => ({ workspacePath: options.folder }));
      if (holder === undefined || (holder === null && text(reason))) throw new MessageProblem(TEXTS.seatUnknown(text(reason) || 'no answer'));
      return { mine: text(holder) !== '' && holder === instance, holder: text(holder) || null, until: text(expiresAt) || null };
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
