import { seats } from './pane-seat.js';
import { changedMeasures, minuteUpdate, QuietPolls } from './pane-progress.js';
import { readPane } from './pane-file.js';
import { fields } from './claude-record.js';
import { freshPlugin, pane, type Loop, type PaneFacts } from './pane.js';
import { gateway } from './pane-gateway.js';
import { sourceStop } from './transcript-file.js';
import type { ClaudeSession } from './claude-session.js';
import { readPage } from './snapshot.js';
import { wellFormed } from './wire-text.js';
import type { Current, Handoff } from './handoff.js';

export interface SummaryTarget {
  readonly sid: string;
  readonly shareRevision: string;
  readonly pid: number;
  readonly native?: { id: string; startedAt?: number };
  readonly finished?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly sampledAt?: number;
  readonly loop?: () => Loop | undefined;
  readonly waiting?: () => Promise<number | undefined>;
  readonly jobs?: () => Promise<{ open: number; attention: number } | undefined>;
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

async function summary(session: ClaudeSession, target: SummaryTarget, polls: QuietPolls) {
  if (!session.transcript) return null;
  const facts: PaneFacts = { status: session.status };
  const page = await readPage(session.transcript, session.sessionId,
    { turns: 1, events: 48, ms: 100, bytes: 48 * 1024 }, undefined, undefined, session.cwd, undefined,
    record => {
      facts.latest ??= record;
      if (!('refused' in facts) && record.type === 'assistant') {
        const quota = fields(record.quotaLimits);
        if (record.error === 'rate_limit' && quota.status === 'rejected' && typeof quota.resetsAt === 'number') {
          facts.refused = [{ kind: quota.rateLimitType, used: 100, reset: quota.resetsAt * 1000 }];
        } else if (!record.error && !record.isApiErrorMessage) facts.refused = [];
      }
      if (!('model' in facts) && record.type === 'assistant' && !record.isApiErrorMessage) {
        facts.model = fields(record.message).model;
      }
      return !('model' in facts);
    });
  if (!page?.verified) return null;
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
  facts.loop = target.loop?.();
  facts.plugin = await readPane(target.env ?? {}, session.sessionId, session.pid, session.procStart);
  facts.now = target.sampledAt;
  const projection = pane(facts);
  if (session.externalQuota) delete projection.quota;
  if (session.seatDir) {
    const seat = await seats.rank(session.seatDir);
    if (seat !== undefined) Object.assign(projection, { seat });
  }
  const now = target.sampledAt ?? Date.now();
  const plugin = freshPlugin(facts);
  const working = projection.activity === 'working';
  const open = page.turns.hasOpenTool || page.partial;
  if (plugin && working && !open) {
    const token = [target.shareRevision, session.sessionId, session.procStart, session.transcript.ino,
      page.boundary, plugin.piece].join(':');
    void polls.sampleAgents(session.transcript.path, now).then(progress => {
      polls.observe(now, token + ':' + progress, true, progress === undefined, true);
    });
  } else polls.observe(now, '', working, open, !!plugin);
  return { ...projection, t: 'x-sx-summary', ch: 0, sid: target.sid, shareRevision: target.shareRevision, name, state, lastLine };
}

export type SummaryCache = Map<string, Record<string, unknown>>;

/** One per catalogue watch. Never wait for a summary in the projection path. */
export class SummaryPublisher {
  readonly #previous = new Map<string, string>();
  readonly #sessions = new Map<string, ClaudeSession>();
  readonly #polls = new Map<string, QuietPolls>();
  readonly #measured = new Map<string, number>();
  #cursor = 0;
  #busy = false;
  #stopped = false;

  constructor(readonly find: (pid: number, prior?: ClaudeSession) => Promise<ClaudeSession | null>, readonly send: SummarySink,
    readonly authorized: () => Promise<boolean>, readonly cache: SummaryCache = new Map()) {}

  stop(): void {
    this.#stopped = true;
    this.#previous.clear();
  }

  async refresh(targets: readonly SummaryTarget[]): Promise<void> {
    if (this.#busy || this.#stopped) return;
    this.#busy = true;
    const visible = new Set(targets.map(item => item.sid));
    for (const sid of this.#previous.keys()) if (!visible.has(sid)) this.#previous.delete(sid);
    for (const sid of this.#sessions.keys()) if (!visible.has(sid)) this.#sessions.delete(sid);
    for (const sid of this.#polls.keys()) if (!visible.has(sid)) this.#polls.delete(sid);
    for (const sid of this.#measured.keys()) if (!visible.has(sid)) this.#measured.delete(sid);
    try {
      const deadline = performance.now() + 1000;
      for (let i = 0; i < Math.min(32, targets.length); i++) {
        if (this.#stopped || performance.now() >= deadline) break;
        this.#cursor %= targets.length;
        const target = targets[this.#cursor++]!;
        try {
          if (!await this.authorized() || !await target.allowed()) continue;
          const next = await this.read(target);
          if (!next) continue;
          if (target.waiting && next.activity !== 'finished') {
            const count = await target.waiting();
            if (count !== undefined) next.messages = count;
          }
          const prior = this.cache.get(target.sid);
          const elapsed = Date.now() - (this.#measured.get(target.sid) ?? -Infinity);
          const record = minuteUpdate(prior, next, elapsed);
          const stamp = JSON.stringify(record);
          if (this.#previous.get(target.sid) === stamp || this.#stopped) continue;
          await target.handoff(current => {
            if (!this.#stopped && this.send(record, current)) {
              this.#previous.set(target.sid, stamp);
              this.cache.set(target.sid, record);
              if (changedMeasures(prior, record)) this.#measured.set(target.sid, Date.now());
            }
          });
        } catch { /* A busy or disappearing source can be rechecked next poll. */ }
      }
    } finally { this.#busy = false; }
  }

  private async read(target: SummaryTarget): Promise<Record<string, unknown> | null> {
    const cached = this.cache.get(target.sid);
    const prior = cached?.shareRevision === target.shareRevision ? cached : undefined;
    let finished = !!target.finished;
    if (!target.finished) {
      const session = await this.find(target.pid).catch(() => null);
      if (session) {
        const bound = this.#sessions.get(target.sid);
        if (bound && (bound.sessionId !== session.sessionId || bound.procStart !== session.procStart)) {
          this.#measured.delete(target.sid);
          this.cache.delete(target.sid);
        }
        this.#sessions.set(target.sid, session);
        const polls = this.#polls.get(target.sid) ?? new QuietPolls();
        this.#polls.set(target.sid, polls);
        const record = await summary(session, target, polls);
        if (record && target.jobs) {
          const jobs = await target.jobs();
          if (jobs) Object.assign(record, { jobs });
        }
        if (record) {
          const { native } = target;
          const route = session.route;
          if (!native || !route || route.client !== native.id) return record;
          return { ...record, ...await gateway(native.id, route.base, native.startedAt ?? 0, record.model) };
        }
        if (!this.cache.has(target.sid)) return null;
        finished = false;
      } else if (prior) {
        // Only the bound lookup can distinguish a lost process from a missed read.
        const bound = this.#sessions.get(target.sid);
        if (bound) {
          try { await this.find(target.pid, bound); }
          catch (error) { finished = sourceStop(error)?.reason === 'session-ended'; }
        }
      }
    }
    if (!prior) return null;
    this.#polls.delete(target.sid);
    const { t, ch, sid, shareRevision, name, lastLine, model, lastProgressAt } = prior;
    return { t, ch, sid, shareRevision, name, lastLine, state: 'unknown',
      ...pane({ finished, model: finished ? model : undefined,
        progress: finished && typeof lastProgressAt === 'number' ? lastProgressAt : undefined }) };
  }
}
