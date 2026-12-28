import { CATALOGUE_MAX_ROWS } from '../local/h2a/runtime/remote-agent/types.js';
import { seats } from './pane-seat.js';
import { changedMeasures, minuteUpdate, QuietPolls } from './pane-progress.js';
import { readPane } from './pane-file.js';
import { PANE_LIMITS, readHeading, type PaneTitle } from './pane-title.js';
import { fields } from './claude-record.js';
import { freshPlugin, pane, type Loop, type PaneFacts } from './pane.js';
import { MessageCounter } from './pane-messages.js';
import { GatewaySample } from './pane-gateway.js';
import { sourceStop } from './transcript-file.js';
import { ClaudeMetadataUnreadable, claudeSource, findClaudeSession, sameClaudeSource, type ClaudeSession } from './claude-session.js';
import { readPage } from './snapshot.js';
import { wellFormed } from './wire-text.js';
import { screenedSummary } from './wire-screen.js';
import { screened } from './masking.js';
import type { CaptureSource, Current, Handoff } from './handoff.js';
import { createClaudeAdapter } from './adapters/claude/index.js';
import { createRegistry, isClaudeAdapter, probeRoot, readRoot, sameBinding } from './adapters/registry.js';
import type { Adapter, Binding as AdapterBinding, Cli, Source } from './adapters/contract.js';

export interface SummaryTarget {
  readonly sid: string;
  readonly shareRevision: string;
  readonly pid: number;
  readonly cliHost?: Cli | null;
  readonly identity?: string;
  readonly native?: { id: string; startedAt?: number };
  readonly finished?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly sampledAt?: number;
  readonly loop?: () => Loop | undefined;
  readonly waiting?: (counter: MessageCounter) => Promise<number | undefined>;
  readonly jobs?: () => Promise<{ open: number; attention: number } | undefined>;
  readonly visible?: Current;
  readonly bindingAllowed?: (binding: AdapterBinding) => boolean;
  readonly captureInstalled?: (binding: AdapterBinding) => Promise<boolean>;
  readonly allowed: (source: CaptureSource | null) => Promise<boolean>;
  readonly handoff: Handoff;
}

export type SummarySink = (record: Record<string, unknown>, current: Current) => boolean;
const states = new Set(['idle', 'busy', 'waiting', 'shell']);
const toolNames: Record<Cli, string> = {
  claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', agy: 'Antigravity',
  vibe: 'Vibe', muse: 'Muse', opencode: 'OpenCode',
};

function label(text: string, max: number, ids: string[]): string {
  let value = wellFormed(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  for (const id of ids) if (id) value = value.replaceAll(id, '');
  value = value.replace(/\b(?:[np]-)?[a-f\d]{8}-[a-f\d-]{27,}\b|\b(?:[np]-)?[a-z0-9_-]{24,}\b/gi, '').trim();
  if (!value || /^\d+$/.test(value) || /^(?:\/|[a-z]:\\)/i.test(value)) return '';
  return Array.from(value).slice(0, max).join('');
}

type Binding = { session: ClaudeSession; cleared: boolean; revision: string; identity?: string; title?: PaneTitle; line?: string; boundary?: number };

function sameSource(a: CaptureSource, b: CaptureSource) {
  return 'cli' in a ? 'cli' in b && sameBinding(a, b) : !('cli' in b) && sameClaudeSource(a, b);
}

function emptySummary(session: ClaudeSession, target: SummaryTarget, name = 'Claude Code') {
  const state = states.has(session.status) ? session.status : 'unknown';
  return { t: 'x-sx-summary', ch: 0, sid: target.sid, shareRevision: target.shareRevision,
    name, lastLine: '', state, ...pane({ status: state }) };
}

async function summary(binding: Binding, target: SummaryTarget, polls: QuietPolls) {
  const { session } = binding;
  if (!session.transcript) return null;
  const facts: PaneFacts = { status: session.status };
  const deadline = performance.now() + PANE_LIMITS.ms;
  const page = await readPage(session.transcript, session.sessionId, PANE_LIMITS, undefined, undefined, session.cwd, undefined,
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
  if (!page || page.retry || !await target.allowed(claudeSource(session))) return null;
  if (page.boundary < (binding.boundary ?? 0)) {
    binding.title = undefined;
    binding.line = undefined;
  }
  binding.boundary = page.boundary;
  const heading = await readHeading(session.transcript, session.sessionId, session.cwd, page.boundary, binding.title, deadline);
  if (heading?.title) binding.title = heading.title;
  const ids = [session.sessionId, target.sid, target.shareRevision, ...page.events.map(event => event.turnId)
    .filter(id => id.length >= 8)];
  const chosen = session.nameSource === 'user' ? session.name ?? '' : '';
  const name = label(chosen, 80, ids) || label(binding.title?.name ?? '', 80, ids) ||
    label(heading?.prompt ?? '', 80, ids) || 'Claude Code';
  // A verified title can precede the first message. Take no content from an unverified page.
  if (!page.verified) return binding.title ? emptySummary(session, target, name) : null;
  let last: string | undefined;
  let appending = false;
  for (const event of page.summaryEvents ?? page.events) {
    if (event.kind === 'status' && event.data.status === 'user_message') {
      last = event.data.metadata.text;
    } else if (event.kind === 'content_delta') {
      last = (appending ? last ?? '' : '') + event.data.delta;
    }
    appending = event.kind === 'content_delta';
  }
  const state = states.has(session.status) ? session.status : 'unknown';
  const lastLine = last === undefined && page.partial ? binding.line ?? '' :
    label((last ?? '').trim().split(/\r?\n/).at(-1) ?? '', 160, ids);
  binding.line = lastLine;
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

// The local identity travels with the delivered record across watch restarts.
// Keep it out of the wire record, including when projecting a finished row.
const origin = Symbol('summary source');
type Sample = { source: CaptureSource | null; record: Record<string, unknown> };
type Cached = Record<string, unknown> & { [origin]: { identity?: string; source: CaptureSource | null } };
export type SummaryCache = Map<string, Cached>;
export type SummaryBindings = Map<string, Binding>;

/** One per catalogue watch. Never wait for a summary in the projection path. */
export class SummaryPublisher {
  readonly #previous = new Map<string, string>();
  readonly #sessions: SummaryBindings;
  readonly #polls = new Map<string, QuietPolls>();
  readonly #measured = new Map<string, number>();
  #cursor = 0;
  readonly #busy = new Set<string>();
  readonly #samples = new Map<string, { key: string; messages: MessageCounter; gateway: GatewaySample }>();
  readonly #controller = new AbortController();
  #stopped = false;

  constructor(readonly find: ((pid: number, prior?: ClaudeSession) => Promise<ClaudeSession | null>) | undefined, readonly send: SummarySink,
    readonly authorized: () => Promise<boolean>, readonly cache: SummaryCache = new Map(), sessions: SummaryBindings = new Map()) {
    this.#sessions = sessions;
  }

  stop(): void {
    this.#stopped = true;
    this.#controller.abort();
    this.#previous.clear();
    this.#samples.clear();
  }

  async refresh(targets: readonly SummaryTarget[]): Promise<void> {
    if (this.#stopped) return;
    const visible = new Set(targets.map(item => item.sid));
    for (const sid of this.#previous.keys()) if (!visible.has(sid)) this.#previous.delete(sid);
    for (const sid of this.#polls.keys()) if (!visible.has(sid)) this.#polls.delete(sid);
    for (const sid of this.#measured.keys()) if (!visible.has(sid)) this.#measured.delete(sid);
    for (const sid of this.#samples.keys()) if (!visible.has(sid)) this.clearSample(sid);
    const batch = [];
    for (let i = 0; i < Math.min(32, targets.length); i++) {
      this.#cursor %= targets.length;
      const target = targets[this.#cursor++]!;
      if (!this.#busy.has(target.sid)) batch.push(this.publish(target));
    }
    await Promise.all(batch);
  }

  private clearSample(sid: string) {
    this.#samples.delete(sid);
    // A finished row may still be waiting for its catalogue handoff.
    const prior = this.cache.get(sid);
    if (!prior) return;
    const { t, ch, shareRevision, name, lastLine, model, lastProgressAt } = prior;
    this.cache.set(sid, { t, ch, sid, shareRevision, name, lastLine, model, lastProgressAt, [origin]: prior[origin] });
  }

  private async publish(target: SummaryTarget) {
    this.#busy.add(target.sid);
    try {
      const cached = this.cache.get(target.sid);
      const prior = cached?.shareRevision === target.shareRevision && cached[origin].identity === target.identity
        ? cached : undefined;
      if (!await this.authorized() || !await target.allowed(target.finished ? prior?.[origin].source ?? null : null)) {
        this.#previous.delete(target.sid);
        this.clearSample(target.sid);
        return;
      }
      const sample = await this.read(target, prior);
      if (!sample) return;
      const { source, record: next } = sample;
      if (target.waiting && this.#samples.has(target.sid) && next.activity !== 'finished') {
        const count = await target.waiting(this.#samples.get(target.sid)!.messages);
        if (count !== undefined) next.messages = count;
      }
      const previous = source && prior?.[origin].source && sameSource(source, prior[origin].source) ? prior : undefined;
      const elapsed = Date.now() - (this.#measured.get(target.sid) ?? -Infinity);
      const record = screenedSummary(minuteUpdate(previous, next, elapsed));
      const stamp = JSON.stringify(record);
      if ((this.#previous.get(target.sid) === stamp && (previous || !source)) || this.#stopped) return;
      // A rename can change during the transcript read or a slow inbox sample.
      const bound = this.#sessions.get(target.sid)?.session;
      if (bound?.nameSource === 'user' && this.#samples.has(target.sid)) {
        const adapter = await this.adapter(target);
        const current = isClaudeAdapter(adapter) && await adapter.lookup(target.pid, bound);
        if (!current || !sameClaudeSource(bound, current) || current.nameSource !== 'user' ||
            (current.name && screened(current.name)) !== bound.name) return;
      }
      await target.handoff(current => {
        if (!this.#stopped && current() && this.send(record, current)) {
          this.#previous.set(target.sid, stamp);
          this.cache.set(target.sid, { ...record, [origin]: { identity: target.identity, source } });
          if (changedMeasures(previous, record)) this.#measured.set(target.sid, Date.now());
        }
      }, source);
    } catch { /* A busy or disappearing source can be rechecked next poll. */ }
    finally { this.#busy.delete(target.sid); }
  }

  private adapter(target: SummaryTarget) {
    const claude = createClaudeAdapter((pid, prior) => this.find ? this.find(pid, prior ?? undefined) :
      findClaudeSession(pid, { env: target.env ?? process.env }, prior));
    return createRegistry(claude)(target.cliHost === undefined && this.find ? 'claude' : target.cliHost ?? null);
  }

  private async nativeSummary(target: SummaryTarget, adapter: Adapter): Promise<Sample | null> {
    this.#sessions.delete(target.sid);
    this.clearSample(target.sid);
    const { identity, sid, pid, shareRevision } = target;
    if (!identity) return null;
    const { signal } = this.#controller;
    const base = { t: 'x-sx-summary', ch: 0, sid, shareRevision, state: 'unknown', name: toolNames[adapter.cli], lastLine: '' };
    const unavailable = { source: null, record: base };
    const root = await readRoot(sid, identity, pid);
    if (!root) return unavailable;
    const result = await probeRoot(adapter, root, null, signal);
    if (result.state !== 'bound' || target.bindingAllowed?.(result.binding) === false ||
        await target.captureInstalled?.(result.binding) === false) return unavailable;
    if (this.#stopped || !await target.allowed(result.binding)) return null;
    let source: Source | undefined;
    try {
      source = await adapter.open(result.binding, signal);
      if (this.#stopped || !await target.allowed(result.binding)) return null;
      const data = await source.summary();
      if ((await probeRoot(adapter, root, result.binding, signal)).state !== 'bound' ||
          await target.captureInstalled?.(result.binding) === false) return unavailable;
      const ids = [sid, shareRevision, result.binding.nativeId];
      return { source: result.binding, record: { ...base, state: data.state,
        name: label(screened(data.title ?? ''), 80, ids) || base.name,
        lastLine: label(screened(data.line ?? ''), 160, ids) } };
    } catch {
      return unavailable;
    } finally {
      await source?.close().catch(() => undefined);
    }
  }

  private async read(target: SummaryTarget, prior?: Cached): Promise<Sample | null> {
    let finished = !!target.finished;
    if (!target.finished) {
      const adapter = await this.adapter(target);
      if (this.#stopped || target.visible?.() === false) return null;
      if (adapter && !isClaudeAdapter(adapter)) return this.nativeSummary(target, adapter);
      const session = isClaudeAdapter(adapter) ? await adapter.lookup(target.pid, null).catch(error => {
        if (error instanceof ClaudeMetadataUnreadable) throw error;
        return null;
      }) : null;
      // A lookup that outlived its terminal must not restore a discarded binding.
      if (this.#stopped || target.visible?.() === false) return null;
      if (session) {
        const source = claudeSource(session);
        if (!await target.allowed(source) || this.#stopped || target.visible?.() === false) return null;
        const previous = this.#sessions.get(target.sid);
        const bound = previous?.session;
        if (bound && !sameClaudeSource(bound, session)) {
          this.#measured.delete(target.sid);
          this.cache.delete(target.sid);
        }
        const key = JSON.stringify([target.identity, target.shareRevision, source]);
        let sample = this.#samples.get(target.sid);
        if (sample?.key !== key) {
          sample = { key, messages: new MessageCounter(), gateway: new GatewaySample() };
          this.#samples.set(target.sid, sample);
        }
        const cleared = !!bound && (bound.sessionId !== session.sessionId ||
          (bound.procStart === session.procStart && !!previous?.cleared));
        const keep = previous && previous.revision === target.shareRevision && previous.identity === target.identity &&
          sameClaudeSource(previous.session, session);
        // No unscreened session title in the map shared across watches.
        const safe = { ...session, name: session.name && screened(session.name) };
        const binding: Binding = { ...(keep ? previous : {}), session: safe, cleared,
          revision: target.shareRevision, identity: target.identity };
        // Leave room for a missed inventory, even if the next one is entirely different.
        this.#sessions.delete(target.sid);
        this.#sessions.set(target.sid, binding);
        if (this.#sessions.size > 2 * CATALOGUE_MAX_ROWS) this.#sessions.delete(this.#sessions.keys().next().value!);
        const polls = this.#polls.get(target.sid) ?? new QuietPolls();
        this.#polls.set(target.sid, polls);
        const record = await summary(binding, target, polls);
        // Keep the cleared pane current across polls before the first new message.
        if (!record) return cleared ? { source, record: emptySummary(session, target) } : null;
        binding.cleared = false;
        if (target.jobs) {
          const jobs = await target.jobs();
          if (jobs) Object.assign(record, { jobs });
        }
        const { native } = target;
        const route = session.route;
        if (!native || !route || route.client !== native.id) return { source, record };
        return { source, record: { ...record, ...await sample.gateway.sample(native.id, route.base, native.startedAt ?? 0, record.model) } };
      } else if (prior) {
        // Only the bound lookup can distinguish a lost process from a missed read.
        const bound = this.#sessions.get(target.sid)?.session;
        if (bound && isClaudeAdapter(adapter)) {
          try { await adapter.lookup(target.pid, bound); }
          catch (error) {
            if (error instanceof ClaudeMetadataUnreadable) throw error;
            finished = sourceStop(error)?.reason === 'session-ended';
          }
        }
      }
    }
    this.#samples.delete(target.sid);
    const source = prior?.[origin].source;
    if (!prior || !source || 'cli' in source) return null;
    this.#polls.delete(target.sid);
    const { t, ch, sid, shareRevision, name, lastLine, model, lastProgressAt } = prior;
    return { source: { ...source, cached: true }, record: { t, ch, sid, shareRevision, name, lastLine, state: 'unknown',
      ...pane({ finished, model: finished ? model : undefined,
        progress: finished && typeof lastProgressAt === 'number' ? lastProgressAt : undefined }) } };
  }
}
