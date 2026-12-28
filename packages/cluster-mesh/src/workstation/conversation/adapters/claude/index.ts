// SPDX-License-Identifier: Apache-2.0

import { ClaudeMetadataUnreadable, findClaudeSession, readRoot, sameClaudeSource, type ClaudeSession } from '../../claude-session.js';
import type { ClaudeTurns, TurnEvent } from '../../claude-turns.js';
import { Follower } from '../../follower.js';
import { screened } from '../../masking.js';
import { readPage, type TranscriptPage } from '../../snapshot.js';
import { fileKey, READ_WINDOW_BYTES, sourceStop } from '../../transcript-file.js';
import type { Adapter, Binding, Item, Page, Probe, Source } from '../contract.js';

type Lookup = (pid: number, prior: ClaudeSession | null) => Promise<ClaudeSession | null>;

/** The qualified stream retains Claude's live hook, paging and approval lifecycle. */
export interface ClaudeAdapter extends Adapter {
  readonly cli: 'claude';
  lookup: Lookup;
  snapshotView(session: ClaudeSession, before?: number): Promise<TranscriptPage | null>;
  followView(session: ClaudeSession, page: TranscriptPage): Follower;
}

function snapshotView(session: ClaudeSession, before?: number, prefix?: TranscriptPage['prefix']) {
  return session.transcript ? readPage(session.transcript, session.sessionId, undefined, before, undefined, session.cwd, prefix)
    : Promise.resolve(null);
}

function followView(session: ClaudeSession, page: TranscriptPage) {
  return new Follower(session.transcript!, page.boundary, page.skipFragment);
}

function project(events: readonly TurnEvent[], cursor: string): Item[] {
  return events.flatMap<Item>((event, index) => {
    const base = { key: `${cursor}:${index}`, turn: event.turnId };
    switch (event.kind) {
      case 'content_delta': return [{ ...base, kind: 'text', text: event.data.delta }];
      case 'tool_call_start': return [{ ...base, kind: 'call', call: event.data.toolCallId,
        name: event.data.name, args: event.data.argumentsText }];
      case 'tool_call_result': return [{ ...base, kind: 'result', call: event.data.toolCallId,
        output: event.data.output, error: event.data.isError }];
      case 'done': return [{ ...base, kind: 'end', reason: event.data.finishReason }];
      case 'error': return [{ ...base, kind: 'error' }];
      case 'status':
        if (event.data.status === 'user_message') return [{ ...base, kind: 'user', text: event.data.metadata.text }];
        if (event.data.status === 'gap') return [{ ...base, kind: 'gap' }];
    }
    return [];
  });
}

function openSource(session: ClaudeSession, signal: AbortSignal, check: () => Promise<void>): Source {
  let closed = false;
  let turns: ClaudeTurns;
  let follower: Follower | undefined;
  let cursor = '';
  const pages = new Map<string, Pick<TranscriptPage, 'before' | 'prefix'>>();
  const current = async () => {
    signal.throwIfAborted();
    if (closed) throw new Error('source closed');
    await check();
    signal.throwIfAborted();
    if (closed) throw new Error('source closed');
  };
  return {
    caps: () => ({ history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: false }),
    async summary() {
      await current();
      const page = await snapshotView(session);
      await current();
      const line = project(page?.verified ? page.events : [], '').reverse()
        .find(item => item.kind === 'user' || item.kind === 'text');
      const { status } = session;
      return { title: session.name && screened(session.name), line: line && 'text' in line ? line.text : undefined,
        state: status === 'busy' || status === 'waiting' || status === 'idle' ? status : 'unknown' };
    },
    async snapshot(before) {
      await current();
      const position = before === undefined ? undefined : pages.get(before);
      if (before !== undefined && position === undefined) throw new Error('invalid history cursor');
      const page = await snapshotView(session, position?.before, position?.prefix);
      await current();
      if (!page?.verified || page.retry) throw new Error('transcript unavailable');
      if (before === undefined) {
        follower = followView(session, page);
        turns = page.turns;
        cursor = String(page.boundary);
      }
      const watermark = String(page.boundary);
      const older = page.before ? `${page.before}:${typeof page.prefix === 'object' ? page.prefix.remaining : page.prefix ?? ''}` : undefined;
      if (older) pages.set(older, { before: page.before, prefix: page.prefix });
      if (pages.size > 64) pages.delete(pages.keys().next().value!);
      return { items: project(page.events, watermark), cursor: watermark, before: older, partial: page.partial };
    },
    async poll(after): Promise<Page> {
      await current();
      if (!follower || after !== cursor) throw new Error('invalid live cursor');
      const result = await follower.poll(READ_WINDOW_BYTES, 32);
      if (result.state !== 'ok') throw new Error('transcript changed');
      const events = [];
      for (const line of result.lines) events.push(...await turns.readAsync(line));
      await current();
      const items = project(events, cursor = String(Number(cursor) + 1));
      return { items, cursor, partial: false };
    },
    async close() { closed = true; pages.clear(); follower = undefined; },
  };
}

export function createClaudeAdapter(find: Lookup, inspect: typeof readRoot = readRoot): ClaudeAdapter {
  const lookup: Lookup = async (pid, prior) => {
    const session = await find(pid, prior);
    return session && Object.freeze({ ...session, transcript: session.transcript && Object.freeze({ ...session.transcript }) });
  };
  const sessions = new WeakMap<Binding, ClaudeSession>();
  return {
    cli: 'claude', lookup, snapshotView, followView,
    async probe(root, prior, signal): Promise<Probe> {
      signal.throwIfAborted();
      const current = async () => {
        const live = await inspect(root.sid, root.identity, root.pid);
        signal.throwIfAborted();
        return live?.start === root.start && live.uid === root.uid;
      };
      if ((prior && (prior.root.identity !== root.identity || prior.root.sid !== root.sid || !sessions.has(prior))) ||
          !await current()) return { state: 'changed' };
      let session;
      try { session = await lookup(root.pid, prior ? sessions.get(prior) ?? null : null); }
      catch (error) {
        if (error instanceof ClaudeMetadataUnreadable) return { state: await current() ? 'ambiguous' : 'changed' };
        const reason = sourceStop(error)?.reason;
        return { state: reason === 'session-ended' ? 'ended' : reason === 'identity-changed' ? 'changed' : 'refused' };
      }
      if (!await current()) return { state: 'changed' };
      if (!session?.transcript) return { state: 'absent' };
      if (session.status === 'ended' || session.status === 'exited') return { state: 'ended' };
      const binding: Binding = Object.freeze({ root: Object.freeze({ ...root }), cli: 'claude', pid: session.pid,
        start: session.procStart, cwd: session.cwd, nativeId: session.sessionId,
        sourceKey: fileKey(session.transcript), version: 'claude-jsonl-v1' });
      if (prior && !sameClaudeSource(sessions.get(prior)!, session)) return { state: 'changed' };
      sessions.set(binding, session);
      return { state: 'bound', binding };
    },
    async open(binding, signal) {
      signal.throwIfAborted();
      const session = sessions.get(binding);
      if (!session) throw new Error('invalid Claude binding');
      const check = async () => {
        const result = await this.probe(binding.root, binding, signal);
        if (result.state !== 'bound') throw new Error('Claude binding retired');
      };
      await check();
      return openSource(session, signal, check);
    },
  };
}

export const adapter = createClaudeAdapter((pid, prior) => findClaudeSession(pid, { env: process.env }, prior));
