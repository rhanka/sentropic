/**
 * The conversations this workstation sends, one stream per open channel.
 * The site asks with `x-sx-watch`. Nothing is read before it asks.
 */
import { LiveTextFiles } from './live-files.js';
import { isClaudeFrame, isSxRecord, isSxWatch } from '../../trunk/index.js';
import { findClaudeSession } from './claude-session.js';
import { createClaudeAdapter } from './adapters/claude/index.js';
import { createRegistry } from './adapters/registry.js';
import { bounded, type ConversationChannel } from './journal.js';
import { ConversationStream, type CloseReason, type StreamOptions } from './stream.js';

export type { ConversationChannel } from './journal.js';

export interface ConversationModule {
  /** A watch record on an open channel: a new reader, a resume, or more credit. */
  watch(channel: ConversationChannel, record: unknown, changeAllowed?: boolean): void;
  /** The channel closed or the link dropped. A reader can resume for two minutes. */
  detach(ch: number, resumable?: boolean): void;
  parkedSids(): readonly string[];
  withdraw(sid: string, keepIdentity?: string): void;
  dispose(): Promise<void>;
}

export interface ConversationOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly findSession?: StreamOptions['findSession'];
  readonly adapterFor?: StreamOptions['adapterFor'];
  readonly installed?: StreamOptions['installed'];
  readonly inspectRoot?: StreamOptions['inspectRoot'];
  /** Local reason even when permission or credit forbids sending a gap. */
  readonly onClose?: (ch: number, reason: CloseReason) => void;
  readonly now?: () => number;
  /** Parking requires a continuous suspend-aware link clock, in milliseconds. */
  readonly readBootMs?: () => number | null;
  /** Can shorten parking, but stops in suspend and cannot establish a safe resume alone. */
  readonly monotonicNow?: () => number;
  readonly intervalMs?: number;
}

export const CONVERSATION_POLL_MS = 250;
/** The site keeps its own copy for the same time. */
const PARK_MS = 120_000;
const MAX_PARKED = 16;
// BRCV-FL4: removal of resolved and cancelled cards on the page remains unverified.
const SEND_WAIT_NOTICES = true;

export function createConversationModule(options: ConversationOptions): ConversationModule {
  const now = options.now ?? Date.now;
  const claude = createClaudeAdapter(options.findSession ??
    ((pid, prior) => findClaudeSession(pid, { env: options.env }, prior)));
  const adapterFor = options.adapterFor ?? createRegistry(claude);
  const live = new Map<number, ConversationStream>();
  type Stamp = { boot: number; mono: number };
  const parked = new Map<ConversationStream, Stamp>();
  let lastBoot = 0;
  let timer: NodeJS.Timeout | null = null;
  const liveText = new LiveTextFiles(options.env);

  function checkParking(): Stamp | null {
    let current: Stamp | null = null;
    try {
      const boot = options.readBootMs?.();
      const mono = options.monotonicNow?.() ?? performance.now();
      if (boot != null && Number.isFinite(boot) && boot >= lastBoot && Number.isFinite(mono)) {
        current = { boot, mono };
      }
    } catch { /* A failed reading invalidates every parked reader. */ }
    // A failed reading drops every parked reader below. New readers can start a new interval.
    lastBoot = current?.boot ?? 0;
    for (const [stream, since] of parked) {
      if (!current || current.boot - since.boot >= PARK_MS ||
          current.mono < since.mono || current.mono - since.mono >= PARK_MS) drop(stream);
    }
    return current;
  }

  function schedule(): void {
    if (timer !== null || (live.size === 0 && parked.size === 0)) return;
    timer = setTimeout(() => {
      timer = null;
      if (parked.size) checkParking();
      // Each stream serializes its own reads. A busy store must not delay other channels.
      for (const stream of live.values()) void stream.tick().catch(() => undefined);
      schedule();
    }, options.intervalMs ?? CONVERSATION_POLL_MS);
    timer.unref();
  }

  function drop(stream: ConversationStream): void {
    parked.delete(stream);
    stream.close();
  }

  function stopIfIdle(): void {
    if (timer !== null && !live.size && !parked.size) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function detach(ch: number, resumable = true): void {
    const stream = live.get(ch);
    if (!stream) return;
    live.delete(ch);
    const since = resumable ? checkParking() : null;
    if (!since) {
      stream.close();
      return stopIfIdle();
    }
    stream.detach();
    parked.set(stream, since);
    if (parked.size > MAX_PARKED) drop(parked.keys().next().value!);
  }

  function open(channel: ConversationChannel): ConversationStream {
    const stream = new ConversationStream(channel.identity, channel.sid, {
      adapterFor, cliHost: channel.cliHost === undefined && options.findSession ? 'claude' : channel.cliHost,
      installed: options.installed, inspectRoot: options.inspectRoot,
      now, liveText, sendWaitNotices: SEND_WAIT_NOTICES, answers: !!channel.withLease,
      claudeEnv: options.env,
      invalidateClaudeSiblings: () => {
        for (const other of live.values()) if (other !== stream && other.sid === channel.sid) other.invalidateClaude();
      },
      onWithdrawn: reason => {
        for (const [ch, item] of live) if (item === stream) {
          live.delete(ch);
          options.onClose?.(ch, reason);
        }
      },
    });
    return stream;
  }

  return {
    watch(channel, record, changeAllowed) {
      const current = live.get(channel.ch);
      if ((record as { t?: string } | null)?.t === 'x-sx-claude') {
        if (current?.identity === channel.identity && isClaudeFrame(record, 'site-to-station') &&
            record.sid === channel.sid && record.ch === channel.ch) {
          void current.claude(record, changeAllowed === true).catch(() => undefined);
        }
        return;
      }
      if ((record as { t?: string } | null)?.t === 'sx.permission') {
        if (current?.identity === channel.identity && isSxRecord(record) && record.t === 'sx.permission') {
          void current.answer(record).catch(() => undefined);
        }
        return;
      }
      if (current?.identity === channel.identity && (record as { t?: string } | null)?.t === 'x-sx-history') {
        return current.history(record);
      }
      if (!isSxWatch(record) || !bounded(record) || record.ch !== channel.ch || record.sid !== channel.sid) return;
      if (current) {
        if (current.identity === channel.identity) current.grant(record);
        return;
      }
      if (record.receivedThroughSeq !== 0 || record.receivedThroughBytes !== 0) return;
      // A reconnect may precede the first scheduled poll after waking.
      if (parked.size) checkParking();
      // An unknown producer starts again from the file. The site clears its old copy.
      let stream = [...parked.keys()].find(item => item.attach(channel, record, true));
      if (stream) parked.delete(stream);
      else {
        stream = open(channel);
        stream.attach(channel, record, false);
      }
      live.set(channel.ch, stream);
      void stream.tick().catch(() => undefined);
      schedule();
    },
    detach,
    parkedSids: () => [...parked.keys()].map(stream => stream.sid),
    withdraw(sid, keepIdentity) {
      for (const stream of parked.keys()) {
        if (stream.sid === sid && stream.identity !== keepIdentity) drop(stream);
      }
      stopIfIdle();
    },
    async dispose() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const streams = [...live.values(), ...parked.keys()];
      for (const stream of streams) stream.close();
      live.clear();
      parked.clear();
      await Promise.all([liveText.settled(), ...streams.map(stream => stream.settled())]);
    },
  };
}
