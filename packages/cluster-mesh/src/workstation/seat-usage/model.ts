export const tools = ['agy', 'claude', 'codex', 'muse', 'vibe'] as const;
export type Tool = typeof tools[number];
export type Period = '5h' | '7d' | 'month' | 'window';
export type Pool = 'all' | 'gemini' | 'claude-gpt';
export type Source = 'rollout' | 'usage' | 'owner';
export type Attempt = 'unavailable' | 'billing-denied' | 'login-required' | 'to-confirm';
export type UnavailableReason = 'not-installed' | 'timeout' | 'failed' | 'not-understood';
export interface Unavailable { reason: UnavailableReason; command?: string }
export type State = 'ready' | 'nearly empty' | 'empty' | 'to reconnect' | 'unknown';

export interface Reading {
  usedPct: number;
  measured: number;
  reset: number | null;
  hint: string | null;
  rounding: number;
  source: Source;
}
export interface Cell { pool: Pool; period: Period; reading: Reading }
export interface Seat {
  tool: Tool;
  name: string;
  alias: number;
  share: boolean;
  checked: number | null;
  started: number | null;
  issue: Attempt | null;
  unavailable?: Unavailable & { at?: number };
  unreadableSince?: number;
  held?: Cell[];
  cells: Cell[];
  latest: string[];
}
export interface Binding { alias: number; revision: number; since: number; acceptedEvent?: number }
export interface Inventory {
  v: 1;
  serial: number;
  seats: Seat[];
  active: Partial<Record<Tool, Binding>>;
  codexEvent: number;
  mcp: boolean;
}
export type Report = { cells: Cell[] } | { issue: 'unavailable'; unavailable?: Unavailable } | { idle: true };
export const toolCommand = (tool: Tool) => tool === 'claude'
  ? 'claude -p /usage --strict-mcp-config' : tool === 'codex' ? undefined : `${tool} usage`;

export const minute = 60_000;
export const hour = 60 * minute;
export const day = 24 * hour;
export const iso = (time: number | null) => time === null ? null : new Date(time).toISOString();
export const timestamp = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 8_640_000_000_000_000;
export const percent = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
export const key = ({ pool, period }: Pick<Cell, 'pool' | 'period'>) => `${pool}/${period}`;
export const nameKey = (name: string) => name.normalize('NFKC').toLowerCase();
export const isTool = (value: unknown): value is Tool => tools.some((tool) => tool === value);
export const safeName = (name: unknown): name is string => typeof name === 'string' &&
  name === name.normalize('NFKC').trim().replace(/ +/g, ' ') &&
  /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]{0,31}$/u.test(name) &&
  !/[\p{L}\p{N}]{13}|^(?:sk|pk|ghp|github|token|secret|key)[ _-]/iu.test(name);

export const periods: Record<Tool, readonly Period[]> = {
  agy: ['5h', '7d'], claude: ['5h', '7d'], codex: ['5h', '7d'], muse: ['window', '7d'], vibe: ['month'],
};
export const pools = (tool: Tool): readonly Pool[] => tool === 'agy' ? ['gemini', 'claude-gpt'] : ['all'];
export const unavailableReasons: readonly UnavailableReason[] = ['not-installed', 'timeout', 'failed', 'not-understood'];
export const isUnavailableReason = (value: unknown): value is UnavailableReason =>
  (unavailableReasons as readonly unknown[]).includes(value);
export function required(tool: Tool, period: Period): boolean {
  return period !== '5h' || tool === 'agy';
}

export function contradicts(previous: Reading, next: Reading): boolean {
  if (previous.reset === null) return previous.usedPct - next.usedPct >= 2;
  if (next.measured >= previous.reset) return false;
  return next.usedPct < previous.usedPct ||
    (next.reset !== null && Math.abs(next.reset - previous.reset) > Math.max(previous.rounding, next.rounding));
}
