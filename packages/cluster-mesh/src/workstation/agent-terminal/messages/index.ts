// SPDX-License-Identifier: Apache-2.0
import { basename } from 'node:path';
import { findProgram } from '../../local/module-process.js';
import { ownEnvironment, type Env } from './environment.js';
import { TEXTS } from '../terminal/texts.js';
import type { PeerMessage, MessageClient, PeerSession, Seat } from '../types.js';
import { MessageProblem, NotWritten, openBridge, type Bridge } from './bridge.js';
import { mailKey } from './journal.js';
import { createVerify, type Verify } from './verify.js';

export interface Messages extends MessageClient {
  /** Name under which the other sessions reach this one, or null before the first answer. */
  name(): string | null;
  close(): Promise<void>;
}
export interface MessagesOptions {
  readonly folder: string;
  readonly env?: Env;
  /** Override the conductor name in the session list. */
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
      env: { ...ownEnvironment(env), ...paneOf(env) } });
  });
  let bridge: Bridge | null = null, opening: Promise<{ bridge: Bridge; instance: string }> | null = null;
  let instance: string | null = null, failedAt = -Infinity, failure = '', closed = false;
  let since = 0;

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
    return opening ??= Promise.resolve().then(async () => {
      if (closed) throw new MessageProblem(TEXTS.messagesEnded);
      try {
        since = Date.now();
        const mine = bridge = open();
        return { bridge: mine, instance: instance = await identify(mine) };
      } catch (error) { throw drop(error); }
    });
  }

  async function call(tool: string, args: (instance: string) => object): Promise<Record<string, unknown>> {
    const { bridge: mine, instance: me } = await connect().catch((error: Error) => { throw new NotWritten(error.message); });
    try { return await mine.call(tool, args(me), CALL_MS); } catch (error) {
      // A refusal, such as an unknown name, comes from a child that still works.
      if (await mine.call('h2a_identity_status', {}, 2_000).then(() => true, () => false)) throw error;
      throw bridge === mine ? drop(error) : error;
    }
  }

  async function unread(box: string, seen?: ReadonlySet<string>) {
    const { envelopes } = await call('h2a_inbox', () => ({ action: 'read', instance: box }));
    if (!Array.isArray(envelopes)) throw new MessageProblem(TEXTS.messagesUnreadable);
    return list(envelopes).flatMap(envelope => {
      const id = text(envelope.id), from = text(record(envelope.actor).instance);
      if (!id || seen?.has(mailKey({ box, from, id }))) return [];
      return [{ envelope, box, from, id, at: text(envelope.createdAt) }];
    });
  }

  return {
    name: () => instance,
    async count(seen) { return (await unread((await connect()).instance, seen)).length; },
    // Read-only. Only the session journal decides which envelopes to skip.
    async read(earlier = [], seen, identified) {
      const { instance: me } = await connect();
      await identified?.(me, since);
      const current = await unread(me, seen);
      const found: typeof current = [];
      for (const { instance: box, since: start } of earlier) {
        if (box === me) continue;
        // A forgotten address must not hide the live box. Retry old addresses on later polls.
        const old = await unread(box, seen).catch(() => []);
        found.push(...old.filter(({ at }) => Date.parse(at) >= start));
      }
      return Promise.all(found.concat(current).slice(0, SHOWN_LIMIT).map(async ({ envelope, box, from, id, at }): Promise<PeerMessage> => {
        const body = record(envelope.body), message = text(body.text);
        const valid = envelope.type === 'event' && body.kind === 'message' && body.topic === 'MESSAGE'
          && !!message.trim() && !!from && record(envelope.target).instance === box;
        return { box, from, id, at, text: message || TEXTS.messageWithoutText(text(envelope.type)),
          verified: valid && await verify(envelope, from, box) };
      }));
    },
    async seat(): Promise<Seat> {
      const { conductor: holder, live, expiresAt, reason } = await call('h2a_conductor', () => ({ workspacePath: options.folder }));
      if (typeof live !== 'boolean' || (holder !== null && !text(holder)) || (holder === null && text(reason))) {
        throw new MessageProblem(TEXTS.seatUnknown(text(reason) || 'no answer'));
      }
      return { mine: live && holder === instance && holder !== null, holder: text(holder) || null, until: text(expiresAt) || null };
    },
    async send(to, message) {
      // The conductor reads the local h2a inbox and validates signatures against that store.
      const answer = await call('h2a_send', () => ({ to, message, backend: 'local' }));
      const id = text(record(answer.envelope).id);
      if (answer.ok !== true || !id.trim()) throw new MessageProblem(TEXTS.messagesUnreadable);
      return id;
    },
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
