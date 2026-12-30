/** The listener of a page, as the context gives it to its owner. */
export type ReaderFollowStateName = 'on' | 'quiet' | 'stopped' | 'nobody';
export type ReaderFollowWaiting = number | 'partial' | 'unknown';

export interface ReaderFollowState {
  state: ReaderFollowStateName;
  session: string | null;
  lastSeen: number | null;
  waiting: ReaderFollowWaiting;
  receivedAt: number | null;
  refreshedAt: number | null;
}

/** A mark that changes with each write of the page and each restart. */
export type FollowWrites = string | number | null;

export interface ReaderFollowContext {
  follow: ReaderFollowState | null;
  writes: FollowWrites;
}

/** How long an open panel waits between two questions about the listener. */
export const FOLLOW_INTERVAL_MS = 15_000;

function time(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** The follow line of a context, or null when it carries none. */
export function normalizeFollow(raw: unknown): ReaderFollowState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const state = value.state;
  if (state !== 'on' && state !== 'quiet' && state !== 'stopped' && state !== 'nobody') return null;
  const session = value.session ?? value.instance;
  const waiting = value.waiting;
  return {
    state,
    session: typeof session === 'string' && session.length > 0 ? session : null,
    lastSeen: time(value.lastSeen ?? value.askedAt),
    waiting: typeof waiting === 'number' && Number.isFinite(waiting) && waiting >= 0 ? waiting
      : waiting === 'partial' || waiting === 'unknown' ? waiting : 'unknown',
    receivedAt: time(value.receivedAt),
    refreshedAt: time(value.refreshedAt),
  };
}

export function normalizeWrites(raw: unknown): FollowWrites {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return null;
}

export interface ReaderFollowDeps {
  /** One question to the context. A failure must change nothing. */
  ask: () => Promise<ReaderFollowContext>;
  onFollow: (follow: ReaderFollowState | null) => void;
  /** The writes mark moved since the last good answer. */
  onWrites: () => void;
  intervalMs?: number;
}

export interface ReaderFollow {
  setOpen(open: boolean): void;
  setVisible(visible: boolean): void;
  /** Ask once now; the plain rhythm carries on when open and visible. */
  askNow(): Promise<void>;
  stop(): void;
}

/**
 * Asks again about the listener while the panel is open and the tab is
 * visible. An answer that moves the writes mark calls `onWrites` once;
 * a failed question keeps the last follow state and the mark.
 */
export function createReaderFollow(deps: ReaderFollowDeps, seed?: Partial<ReaderFollowContext>): ReaderFollow {
  let follow = seed?.follow ?? null;
  let writes = normalizeWrites(seed?.writes);
  let open = false;
  let visible = true;
  let stopped = false;
  let asking: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interval = deps.intervalMs ?? FOLLOW_INTERVAL_MS;
  const active = () => !stopped && open && visible;

  function schedule() {
    clearTimeout(timer);
    if (active()) timer = setTimeout(() => { void cycle(); }, interval);
  }

  function cycle(): Promise<void> {
    if (asking) return asking;
    asking = (async () => {
      try {
        const answer = await deps.ask();
        if (stopped) return;
        const next = answer.follow ?? null;
        if (JSON.stringify(next) !== JSON.stringify(follow)) {
          follow = next;
          deps.onFollow(follow);
        }
        const mark = normalizeWrites(answer.writes);
        if (mark !== null) {
          const moved = writes !== null && String(mark) !== String(writes);
          writes = mark;
          if (moved) deps.onWrites();
        }
      } catch { /* a failed question changes nothing */ }
      finally {
        asking = undefined;
        schedule();
      }
    })();
    return asking;
  }

  function gate() {
    if (active()) void cycle();
    else clearTimeout(timer);
  }

  return {
    setOpen(next) { open = next; gate(); },
    setVisible(next) { visible = next; gate(); },
    askNow: cycle,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
