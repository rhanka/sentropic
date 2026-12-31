import { isClaudeFrame } from "../../../src/trunk/claude-change.js";
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import { isSxRecord } from '../../../src/trunk/sx.js';
import type { ConversationChannel } from '../../../src/workstation/conversation/journal.js';
import { LiveTextFiles } from '../../../src/workstation/conversation/live-files.js';
import { findClaudeSession, type ClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { fakeClaude, liveProof, SESSION, user } from './fixtures.js';

// Drive exactly one poll per step, without real waits or a running CLI.
export async function opened(limit = 8, first: string | null = user('u', 'go'), live = false, sendWaitNotices = false,
  answersOff = false) {
  const claude = fakeClaude(first === null ? null : [first]);
  if (answersOff) {
    const dir = join(claude.env.HOME, '.config', 'sentropic', 'live-text');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'answers.off'), '');
  }
  const closed = vi.fn();
  const lookup = vi.fn((pid: number, prior?: ClaudeSession | null) => findClaudeSession(pid, claude, prior));
  const allowed = vi.fn(() => true);
  const now = vi.fn(Date.now);
  const stream = new ConversationStream('share', 'native:demo', {
    now, sendWaitNotices, answers: true, findSession: lookup, onWithdrawn: closed, liveText: live ? new LiveTextFiles(claude.env) : undefined,
  });
  const sent: Record<string, any>[] = [];
  const pages: Record<string, any>[] = [];
  const sid = 'native:demo';
  const watch = { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: limit, sendLimitBytes: 131072 } as const;
  const handoff = vi.fn(() => true);
  const channel: ConversationChannel = {
    ch: 2, sid, pid: claude.pid, identity: stream.identity, allowed,
    handoff: async send => { if (handoff() && allowed()) send(() => allowed()); },
    send(record) {
      if (record.t === 'x-sx-page') {
        pages.push(record);
        return Buffer.byteLength(JSON.stringify(record));
      }
      if (record.t === 'x-sx-claude') {
        expect(isClaudeFrame({ ...record, v: 1, s: 1 }, 'station-to-site')).toBe(true);
        sent.push(record);
        return Buffer.byteLength(JSON.stringify(record));
      }
      expect(isSxRecord({ ...record, ch: 2, s: sent.length + 1 })).toBe(true);
      sent.push(record);
      return Buffer.byteLength(JSON.stringify(record));
    },
  };
  expect(stream.attach(channel, watch, false)).toBe(true);
  await stream.tick();
  expect(sent).toHaveLength(first?.endsWith('\n') ? 2 : 0);
  const older = (requestId = 'older') => stream.history({
    v: 1, t: 'x-sx-history', ch: 2, sid, s: 2, producer: stream.producer, requestId, before: null,
  });
  return { claude, closed, lookup, allowed, handoff, stream, sent, producer: stream.producer, watch, pages, older, now, channel };
}

export const ask = { prompt: 'prompt-1', agent: null, tool: 'Bash', input: { command: 'ls -l', description: 'List files' } };
const streams = new Set<ConversationStream>();
afterEach(() => { for (const stream of streams) stream.close(); streams.clear(); });

export async function waiting(limit = 8, enabled = true, first = user('u', 'go', { promptId: ask.prompt }), answersOff = false) {
  const test = await opened(limit, first, true, enabled, answersOff);
  const { now, claude, sent, stream } = test;
  streams.add(stream);
  const at = Date.now();
  now.mockReturnValue(at);
  const dir = join(claude.env.HOME, '.config', 'sentropic', 'live-text');
  const path = (ext: string) => join(dir, SESSION + '.' + ext);
  const put = (extra = {}, request = {}) => writeFileSync(path('ask'), JSON.stringify({
    v: 1, source: 'claude-code', session: SESSION, ...liveProof(claude), since: at, at, asks: [{ ...ask, ...request }], ...extra,
  }), { mode: 0o600 });
  const status = (extra = {}) => claude.setSession({
    status: 'waiting', statusUpdatedAt: at, waitingFor: 'permission prompt', ...extra,
  });
  status();
  const kinds = () => sent.slice(2).map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind);
  const last = () => sent.at(-1)!.payload.data.metadata;
  const poll = async (n = 1) => { for (let i = 0; i < n; i++) await stream.tick(); };
  return { ...test, at, dir, path, put, status, kinds, last, poll };
}
