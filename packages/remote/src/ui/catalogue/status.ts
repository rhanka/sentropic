import type { SessionRow, SessionSummary } from './naming.ts';

// What a workstation measures of a session. Each field is read by itself: one that is missing, unknown or out of range
// says nothing, and nothing stands in for it, neither a zero nor an older figure.

const ACTIVITIES = ['working', 'waiting_human', 'waiting_background', 'idle', 'stalled', 'stuck', 'finished', 'unknown'] as const;
const LOOPS = ['armed', 'suspended', 'none'] as const;
const WINDOWS = ['five_hour', 'seven_day', 'spend_limit'] as const;
const GATEWAYS = ['off', 'idle', 'active', 'rate-limited', 'unavailable', 'unknown'] as const;
const MODEL = /^[\w.:/@[\]-]{1,64}$/;
/** The last moment that a date can hold. */
const LATEST = 8.64e15;
/** As far as a workstation counts the messages of a session. */
const MESSAGES = 4096;

/** `open` is of this page alone: nobody has read a state yet. */
type Activity = typeof ACTIVITIES[number] | 'open';
/** One limit of the quota: what is left of it in percent, and when it starts again. */
export interface QuotaWindow { readonly kind: typeof WINDOWS[number]; readonly left: number; readonly reset: number }
export interface Measured {
  readonly activity: Activity;
  readonly loop?: typeof LOOPS[number];
  /** When the session last went forward, in milliseconds. */
  readonly progress?: number;
  /** The short name of the model that answered last. */
  readonly model?: string;
  /** Behind a gateway at rest, the short name of the model that answered in its place. */
  readonly served?: string;
  /** What is left of its context, in percent. */
  readonly context?: number;
  readonly quota?: readonly QuotaWindow[];
  /** A mark, neither a count nor an account: on one workstation, the sessions of the same seat share a quota. */
  readonly seat?: number;
  /** The messages of other agents that wait for it. */
  readonly messages?: number;
  readonly gateway?: typeof GATEWAYS[number];
  /** The work that it gave to others. A job can be in both counts, or in the second one alone: nothing is added or taken away. */
  readonly jobs?: { readonly open: number; readonly attention: number };
}

// An older workstation gives the state alone. Where the conversation is not read, there is only the word of the agent. Every
// session says « working » from its start, also at rest or in front of a question: that word only tells that it is there.
const FORMER = new Map<unknown, Activity>([['busy', 'working'], ['waiting', 'waiting_human'], ['idle', 'idle'], ['shell', 'unknown']]);
const DECLARED = new Map<unknown, Activity>([['working', 'open'], ['waiting', 'waiting_human'], ['idle', 'idle']]);

const among = <Word>(words: readonly Word[], value: unknown) => words.find((word) => word === value);
const isCount = (value: unknown, least: number, most = Number.MAX_SAFE_INTEGER): value is number =>
  Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;
const isShare = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 100;
/** Rounded down: at least that much is left. Nothing is left only when all of it is used. */
const leftOf = (used: number) => used === 100 ? 0 : Math.max(1, Math.floor(100 - used));

function quotaOf(value: unknown): readonly QuotaWindow[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const windows = WINDOWS.flatMap((kind) => value.filter((window) => window?.kind === kind && isShare(window.used) && isCount(window.reset, 1, LATEST))
    .slice(0, 1).map(({ used, reset }): QuotaWindow => ({ kind, left: leftOf(used), reset })));
  // One wrong window, or the same one twice: nobody knows which of them to believe.
  return windows.length === value.length ? windows : undefined;
}

function jobsOf(value: unknown): Measured['jobs'] {
  const { open, attention } = (value ?? {}) as { readonly open?: unknown; readonly attention?: unknown };
  return isCount(open, 0) && isCount(attention, 0) ? { open, attention } : undefined;
}

/** `claude-opus-5-6` is Opus 5.6. A name of another form stays as it came. */
export function modelName(id: string): string {
  const name = id.replace(/\[[^\]]*\]$/, '');
  const [, family, version, first, last] = /^claude-(?:([a-z]+)-(\d{1,2}(?:-\d{1,2})?)|(\d{1,2}(?:-\d{1,2})?)-([a-z]+))(?:-\d{8}|-latest)?$/.exec(name) ?? [];
  const word = family ?? last;
  if (word) return `${word[0].toUpperCase()}${word.slice(1)} ${(version ?? first).replace('-', '.')}`;
  const gpt = /^gpt-(\d+(?:\.\d+)?(?:-[a-z]+)*)(?:-\d{4}-\d{2}-\d{2})?$/.exec(name)?.[1];
  return gpt ? `GPT-${gpt.replaceAll('-', ' ')}` : name;
}
const modelOf = (value: unknown) => typeof value === 'string' && MODEL.test(value) ? modelName(value) || undefined : undefined;

/** `declared`: the word of the agent, in the words of this page. */
export function measured({ summary }: Pick<SessionRow, 'summary'>, declared = ''): Measured {
  const { activity, state, loop, lastProgressAt, model, contextUsed, quota, seat, messages, gateway, served, jobs }: SessionSummary = summary ?? {};
  const [asked, other, route] = [modelOf(model), modelOf(served), among(GATEWAYS, gateway)];
  return {
    activity: among(ACTIVITIES, activity) ?? FORMER.get(state) ?? DECLARED.get(declared) ?? 'unknown',
    loop: among(LOOPS, loop),
    progress: isCount(lastProgressAt, 1, LATEST) ? lastProgressAt : undefined,
    model: asked,
    // While a request is on its way the gateway only plans, and without the model that was asked there is nothing to compare.
    served: asked && route === 'idle' && other !== asked ? other : undefined,
    context: isCount(contextUsed, 0, 100) ? leftOf(contextUsed) : undefined,
    quota: quotaOf(quota),
    seat: isCount(seat, 1) ? seat : undefined,
    messages: isCount(messages, 0, MESSAGES) ? messages : undefined,
    gateway: route,
    jobs: jobsOf(jobs),
  };
}
