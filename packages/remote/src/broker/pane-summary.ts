import type { SummaryNotice } from './protocol.ts';

// Stall alerts stay local to the workstation. An omitted activity lets the
// page fall back to state in ui/catalogue/status.ts.
const STATES = ['idle', 'busy', 'waiting', 'shell', 'unknown'] as const;
const ACTIVITIES = ['working', 'waiting_human', 'waiting_background', 'idle', 'finished', 'unknown'] as const;
const LOOPS = ['armed', 'suspended', 'none'] as const;
const GATEWAYS = ['off', 'idle', 'active', 'rate-limited', 'unavailable', 'unknown'] as const;
const WINDOWS = ['five_hour', 'seven_day', 'spend_limit'] as const;
const LATEST = 8.64e15;

const word = <T extends string>(words: readonly T[], value: unknown) => words.find(w => w === value);
const count = (value: unknown, min = 0, max = 10_000): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const line = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= 2 * max && [...value].length <= max &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);

// Provider/model and model@version are valid. Paths, account addresses and
// credentials must not become model labels.
function modelId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[\w.:/@[\]-]{1,64}$/.test(value)) return;
  if (/^(?:\/|[a-z]:\/|sk-|gh[pousr]_|github_pat_)|(?:^|\/)\.{1,2}(?:\/|$)|\/\/|@[\w.-]+\.[a-z]{2,}$/i.test(value)) return;
  return value;
}

function limits(value: unknown, now: number) {
  if (!Array.isArray(value) || !value.length || value.length > WINDOWS.length) return;
  const result: { kind: typeof WINDOWS[number]; used: number; reset: number }[] = [];
  for (const window of value) {
    if (!object(window)) return;
    const { used, reset } = window;
    const kind = word(WINDOWS, window.kind);
    if (!kind || result.some(w => w.kind === kind) || !count(reset, 1, LATEST) ||
        typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return;
    result.push({ kind, used, reset });
  }
  const current = result.filter(window => window.reset > now);
  return current.length ? current : undefined;
}

/** A complete replacement, including on a 0.52 workstation. Copy only display
 * fields, never a workstation object, even inside jobs or a quota window. */
export function readSummary(record: SummaryNotice, now = Date.now()) {
  const { sid, shareRevision, name, lastLine, contextUsed, lastProgressAt, messages, jobs, seat } = record;
  const state = word(STATES, record.state);
  if (record.t !== 'x-sx-summary' || record.ch !== 0 ||
      typeof sid !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(sid) ||
      typeof shareRevision !== 'string' || !/^[\w-]{22}$/.test(shareRevision) ||
      !line(name, 80) || !name.trim() || !state || !line(lastLine, 160)) return;
  const activity = word(ACTIVITIES, record.activity);
  const loop = word(LOOPS, record.loop);
  const gateway = word(GATEWAYS, record.gateway);
  const model = modelId(record.model);
  const served = modelId(record.served);
  const quota = limits(record.quota, now);
  const summary = {
    name, state, lastLine,
    ...(activity && { activity }),
    ...(loop && { loop }),
    ...(count(lastProgressAt, 1, LATEST) && lastProgressAt % 60_000 === 0 && { lastProgressAt }),
    ...(model && { model }),
    ...(count(contextUsed, 0, 100) && { contextUsed }),
    ...(quota && { quota }),
    ...(count(messages, 0, 4096) && { messages }),
    ...(gateway && { gateway }),
    ...(gateway === 'idle' && model && served && served !== model && { served }),
    ...(object(jobs) && count(jobs.open) && count(jobs.attention) && { jobs: { open: jobs.open, attention: jobs.attention } }),
    ...(count(seat, 1) && { seat }),
  };
  return { sid, shareRevision, summary };
}

export type PaneSummary = NonNullable<ReturnType<typeof readSummary>>['summary'];
