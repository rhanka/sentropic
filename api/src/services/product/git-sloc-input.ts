import { z } from 'zod';
import { CURSOR_MAX_BYTES, CURSOR_MAX_LIMIT } from './cursor';

const text = z.string().min(1).regex(/\S/u).refine(v => !v.includes('\0'));
const workspaceId = text.max(128);
const cloneId = z.string().regex(/^clone:[a-zA-Z0-9._:-]+$/u);
const dateIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).refine(v => {
  const parsed = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v;
}, 'Invalid calendar date');
const commitOid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const limit = z.number().int().positive().max(CURSOR_MAX_LIMIT);
const cursor = z.string().min(1).max(CURSOR_MAX_BYTES);

export const SLOC_RULES_VERSION_LABEL = 'sloc-rules/1' as const;
export const SLOC_BASIS_NOTE =
  'default_branch and merged_prs totals can legitimately differ due to direct commits, non-default base branches, UTC boundary timing, and partial PR attribution.' as const;

export const SLOC_WINDOW = z.enum(['7d', '30d', '90d', '180d', '365d', 'all']);
export type SlocWindow = z.infer<typeof SLOC_WINDOW>;

const WINDOW_DAYS: Record<Exclude<SlocWindow, 'all'>, number> = {
  '7d': 7, '30d': 30, '90d': 90, '180d': 180, '365d': 365,
};

// Maps a summary window to an inclusive UTC day range [from, to]; 'all' returns nulls.
export const slocWindowRange = (window: SlocWindow, now: Date = new Date()): { from: string | null; to: string | null } => {
  if (window === 'all') return { from: null, to: null };
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const from = new Date(to.getTime() - (WINDOW_DAYS[window] - 1) * 86_400_000);
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
};
export const SLOC_BASIS = z.enum(['default_branch', 'merged_prs']);
export const SLOC_GRANULARITY = z.enum(['day', 'week', 'month']);
export const SLOC_GROUP_BY = z.enum(['total', 'workspace', 'repo']);
export const SLOC_PR_STATE_FILTER = z.enum(['open', 'closed', 'merged', 'all']);

const MAX_BUCKETS = { day: 366, week: 260, month: 120 } as const;

const spanWithinLimit = (granularity: 'day' | 'week' | 'month', from?: string, to?: string): boolean => {
  if (!from || !to) return true;
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (end < start) return false;
  const days = Math.floor((end - start) / 86_400_000) + 1;
  if (granularity === 'day') return days <= MAX_BUCKETS.day;
  if (granularity === 'week') return Math.ceil(days / 7) <= MAX_BUCKETS.week;
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  return (ty - fy) * 12 + (tm - fm) + 1 <= MAX_BUCKETS.month;
};

const slocSummary = z.strictObject({
  workspaceId: workspaceId.optional(),
  cloneId: cloneId.optional(),
  window: SLOC_WINDOW.optional(),
  basis: SLOC_BASIS.optional(),
});

const slocSeries = z.strictObject({
  workspaceId: workspaceId.optional(),
  cloneId: cloneId.optional(),
  granularity: SLOC_GRANULARITY,
  basis: SLOC_BASIS.optional(),
  groupBy: SLOC_GROUP_BY.optional(),
  from: dateIso.optional(),
  to: dateIso.optional(),
  limit: limit.optional(),
  cursor: cursor.optional(),
}).refine(args => spanWithinLimit(args.granularity, args.from, args.to), {
  message: 'Date window exceeds maximum bucket span or from > to',
});

const slocPrs = z.strictObject({
  workspaceId: workspaceId.optional(),
  cloneId: cloneId.optional(),
  state: SLOC_PR_STATE_FILTER.optional(),
  from: dateIso.optional(),
  to: dateIso.optional(),
  limit: limit.optional(),
  cursor: cursor.optional(),
}).refine(args => !args.from || !args.to || args.from <= args.to, {
  message: 'from must be <= to',
});

const slocPrDetail = z.strictObject({
  prNumber: z.number().int().positive(),
  workspaceId,
  cloneId: cloneId.optional(),
  headOid: commitOid.optional(),
});

export const gitSlocInputs = { slocSummary, slocSeries, slocPrs, slocPrDetail };
export type GitSlocOperation = keyof typeof gitSlocInputs;
export type GitSlocInput<K extends GitSlocOperation> = z.infer<typeof gitSlocInputs[K]>;
