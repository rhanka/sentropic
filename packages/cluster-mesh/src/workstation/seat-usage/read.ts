import { hour, iso, key, minute, nameKey, periods, pools, required, type Inventory, type Period, type Reading, type State } from './model.js';
import { readStore } from './store.js';

type WindowStatus = 'fresh' | 'stale' | 'reset' | 'last known' | 'unmeasured';

function windowStatus(last: Reading | undefined, expiry: number, available: boolean, now: number): WindowStatus {
  if (!last) return 'unmeasured';
  if (last.measured > now) return 'last known';
  if (last.reset !== null && last.reset <= now) return 'reset';
  if (expiry <= now) return 'stale';
  return available ? 'fresh' : 'last known';
}

function usageState(used: number): State {
  if (used === 100) return 'empty';
  return used >= 90 ? 'nearly empty' : 'ready';
}

function windowView(period: Period, last: Reading | undefined, available: boolean, now: number) {
  const age = period === '7d' || period === 'month' ? hour : 15 * minute;
  const expiry = last ? Math.min(last.measured + age, (last.reset ?? Infinity) - last.rounding) : 0;
  const status = windowStatus(last, expiry, available, now);
  return { period, status, state: last && status === 'fresh' ? usageState(last.usedPct) : 'unknown' as const,
    last: last ? { usedPct: Math.round(last.usedPct * 10) / 10, measuredAt: iso(last.measured), resetsAt: iso(last.reset),
      resetHint: last.hint, freshUntil: iso(Math.max(last.measured, expiry)), source: last.source,
      ...(last.hint && /^[0-9]+[dhm]/.test(last.hint) ? { resetMarginMs: last.rounding } : {}) } : null };
}

function poolState(states: State[]): State {
  if (states.includes('empty')) return 'empty';
  if (states.includes('unknown')) return 'unknown';
  return states.includes('nearly empty') ? 'nearly empty' : 'ready';
}

export function projectAccounts(data: Inventory, now: number, audience: 'cli' | 'mcp') {
  const ordered = [...data.seats].sort((a, b) => a.alias - b.alias);
  const accounts = ordered.map((row) => {
    const active = data.active[row.tool]?.alias === row.alias;
    const available = row.issue === null;
    const groups = pools(row.tool).map((pool) => {
      const windows = periods[row.tool].map((period) => {
        const cell = row.cells.find((entry) => entry.pool === pool && entry.period === period);
        return windowView(period, cell?.reading, available && (active || cell?.reading.source === 'owner') && row.latest.includes(key({ pool, period })), now);
      });
      return { pool, windows, state: poolState(windows.filter((w) => w.last || required(row.tool, w.period)).map((w) => w.state)) };
    });
    const states = groups.map((pool) => pool.state);
    const windows = groups.flatMap((pool) => pool.windows);
    const mixed = states.includes('empty') && states.some((state) => state !== 'empty');
    const state = row.issue === 'login-required' ? 'to reconnect' :
      row.issue || mixed ? 'unknown' : poolState(states);
    const reason = row.issue ?? (mixed ? 'partial' : windows.every((w) => !w.last) ? 'unmeasured' :
      state !== 'unknown' ? null : windows.some((w) => w.status === 'fresh') ? 'partial' :
      windows.some((w) => w.status === 'reset') ? 'reset' :
      windows.some((w) => w.status === 'stale') ? 'stale' : active ? 'partial' : 'inactive');
    const sameTool = ordered.filter((seat) => seat.tool === row.tool);
    const number = sameTool.indexOf(row) + 1;
    const generated = /^account ([1-9]\d*)$/.exec(nameKey(row.name));
    const collision = generated && Number(generated[1]) <= sameTool.length && Number(generated[1]) !== number;
    const cause = row.issue === 'unavailable' && row.unavailable?.at === row.checked ? row.unavailable : null;
    return { tool: row.tool, name: audience === 'cli' || (row.share && !collision) ? row.name : `account ${number}`,
      active, state, checkedAt: iso(row.checked), reason,
      unreadableSince: iso(row.unreadableSince ?? (row.issue === 'unavailable' ? row.checked : null)),
      unavailable: cause ? { reason: cause.reason, ...(cause.command ? { command: cause.command } : {}) } : null,
      pools: groups };
  });
  accounts.sort((a, b) => a.tool.localeCompare(b.tool, 'en') || a.name.localeCompare(b.name, 'en', { numeric: true }));
  return { v: 1 as const, asOf: iso(now), accounts };
}

export function readAccounts(dir: string, uid: number, now: number, audience: 'cli' | 'mcp') {
  const data = readStore(dir, uid);
  if (audience === 'mcp' && !data.mcp) return null;
  return projectAccounts(data, now, audience);
}
