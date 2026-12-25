import type { ClaudeSession } from './claude-session.js';
import { readPage } from './snapshot.js';
import { wellFormed } from './wire-text.js';
import type { Current, Handoff } from './handoff.js';

export interface SummaryTarget {
  readonly sid: string;
  readonly shareRevision: string;
  readonly pid: number;
  readonly allowed: () => Promise<boolean>;
  readonly handoff: Handoff;
}

export type SummarySink = (record: Record<string, unknown>, current: Current) => boolean;
const states = new Set(['idle', 'busy', 'waiting', 'shell']);

function label(text: string, max: number, ids: string[]): string {
  let value = wellFormed(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  for (const id of ids) if (id) value = value.replaceAll(id, '');
  value = value.replace(/\b(?:[np]-)?[a-f\d]{8}-[a-f\d-]{27,}\b|\b(?:[np]-)?[a-z0-9_-]{24,}\b/gi, '').trim();
  if (!value || /^\d+$/.test(value) || /^(?:\/|[a-z]:\\)/i.test(value)) return '';
  return Array.from(value).slice(0, max).join('');
}

async function summary(session: ClaudeSession, target: SummaryTarget) {
  if (!session.transcript) return null;
  const page = await readPage(session.transcript, session.sessionId,
    { turns: 1, events: 48, ms: 100, bytes: 48 * 1024 }, undefined, undefined, session.cwd);
  if (!page?.verified || page.retry) return null;
  const ids = [session.sessionId, target.sid, target.shareRevision, ...page.events.map(event => event.turnId)
    .filter(id => id.length >= 8)];
  let prompt = '';
  let last = '';
  let appending = false;
  for (const event of page.events) {
    if (event.kind === 'status' && event.data.status === 'user_message') {
      last = prompt = event.data.metadata.text;
    } else if (event.kind === 'content_delta') {
      last = (appending ? last : '') + event.data.delta;
    }
    appending = event.kind === 'content_delta';
  }
  const name = label(session.name ?? '', 80, ids) || label(prompt, 80, ids) || 'Claude Code';
  const state = states.has(session.status) ? session.status : 'unknown';
  const lastLine = label(last.trim().split(/\r?\n/).at(-1) ?? '', 160, ids);
  return { t: 'x-sx-summary', ch: 0, sid: target.sid, shareRevision: target.shareRevision, name, state, lastLine };
}

/** One per catalogue watch. Never wait for a summary in the projection path. */
export class SummaryPublisher {
  readonly #previous = new Map<string, string>();
  #busy = false;
  #stopped = false;

  constructor(readonly find: (pid: number) => Promise<ClaudeSession | null>, readonly send: SummarySink,
    readonly authorized: () => Promise<boolean>) {}

  stop(): void {
    this.#stopped = true;
    this.#previous.clear();
  }

  async refresh(targets: readonly SummaryTarget[]): Promise<void> {
    if (this.#busy || this.#stopped) return;
    this.#busy = true;
    const visible = new Set(targets.map(item => item.sid));
    for (const sid of this.#previous.keys()) if (!visible.has(sid)) this.#previous.delete(sid);
    try {
      for (const target of targets) {
        if (this.#stopped) break;
        try {
          if (!await this.authorized() || !await target.allowed()) continue;
          const session = await this.find(target.pid);
          if (!session || this.#stopped) continue;
          const record = await summary(session, target);
          if (!record) continue;
          const stamp = JSON.stringify(record);
          if (this.#previous.get(target.sid) === stamp || this.#stopped) continue;
          await target.handoff(current => {
            if (!this.#stopped && this.send(record, current)) this.#previous.set(target.sid, stamp);
          });
        } catch { /* A busy or disappearing source can be rechecked next poll. */ }
      }
    } finally { this.#busy = false; }
  }
}
