import type { SessionRow, SessionSummary } from './naming.ts';

// What a workstation measures of a session. Each field is read by itself: one that is missing, unknown or out of range
// says nothing, and nothing stands in for it, neither a zero nor an older figure.

const ACTIVITIES = ['working', 'waiting_human', 'waiting_background', 'idle', 'stalled', 'stuck', 'finished', 'unknown'] as const;
const LOOPS = ['armed', 'suspended', 'none'] as const;
const WINDOWS = ['five_hour', 'seven_day', 'spend_limit'] as const;
const MODEL = /^[\w.:/@[\]-]{1,64}$/;
/** The last moment that a date can hold. */
const LATEST = 8.64e15;

type Activity = typeof ACTIVITIES[number];
/** One limit of the quota: what is left of it in percent, and when it starts again. */
export interface QuotaWindow { readonly kind: typeof WINDOWS[number]; readonly left: number; readonly reset: number }
export interface Measured {
  readonly activity: Activity;
  readonly loop?: typeof LOOPS[number];
  /** When the session last went forward, in milliseconds. */
  readonly progress?: number;
  /** The short name of the model that answered last. */
  readonly model?: string;
  /** What is left of its context, in percent. */
  readonly context?: number;
  readonly quota?: readonly QuotaWindow[];
}

// An older workstation gives the state alone. Where the conversation is not read, there is only the word of the agent.
const FORMER = new Map<unknown, Activity>([['busy', 'working'], ['waiting', 'waiting_human'], ['idle', 'idle'], ['shell', 'unknown']]);
const DECLARED = new Map<unknown, Activity>([['working', 'working'], ['waiting', 'waiting_human'], ['idle', 'idle']]);

const among = <Word>(words: readonly Word[], value: unknown) => words.find((word) => word === value);
const isShare = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 100;
const isMoment = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= LATEST;
/** Rounded down: at least that much is left. Nothing is left only when all of it is used. */
const leftOf = (used: number) => used === 100 ? 0 : Math.max(1, Math.floor(100 - used));

function quotaOf(value: unknown): readonly QuotaWindow[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const windows = WINDOWS.flatMap((kind) => value.filter((window) => window?.kind === kind && isShare(window.used) && isMoment(window.reset))
    .slice(0, 1).map(({ used, reset }): QuotaWindow => ({ kind, left: leftOf(used), reset })));
  // One wrong window, or the same one twice: nobody knows which of them to believe.
  return windows.length === value.length ? windows : undefined;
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

/** `declared`: the word of the agent, in the words of this page. */
export function measured({ summary }: Pick<SessionRow, 'summary'>, declared = ''): Measured {
  const { activity, state, loop, lastProgressAt, model, contextUsed, quota }: SessionSummary = summary ?? {};
  return {
    activity: among(ACTIVITIES, activity) ?? FORMER.get(state) ?? DECLARED.get(declared) ?? 'unknown',
    loop: among(LOOPS, loop),
    progress: isMoment(lastProgressAt) ? lastProgressAt : undefined,
    model: typeof model === 'string' && MODEL.test(model) ? modelName(model) || undefined : undefined,
    context: isShare(contextUsed) && Number.isInteger(contextUsed) ? leftOf(contextUsed) : undefined,
    quota: quotaOf(quota),
  };
}
