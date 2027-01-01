import { day, hour, minute, percent, type Cell, type Period, type Pool, type Source, type Tool } from './model.js';

const pct = '(\\d{1,3}(?:\\.\\d+)?)';

const datePattern = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:?\\d{2})';
const dateOnly = new RegExp(`^${datePattern}$`);
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function parseInstant(value: string): number | null {
  if (!dateOnly.test(value)) return null;
  const day = value.slice(0, 10);
  const date = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day || value.slice(11, 13) > '23') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && time >= 0 ? time : null;
}

export function sample(pool: Pool, period: Period, usedPct: number, measured: number,
  reset: number | null, source: Source, hint: string | null = null, rounding = 0): Cell | null {
  if (!percent(usedPct) || (reset !== null && reset <= measured)) return null;
  return { pool, period, reading: { usedPct, measured, reset, source, hint, rounding } };
}

export function countdown(value: string): { ms: number; rounding: number; hint: string } | null {
  const match = /^(?:(\d{1,3})d\s*)?(?:(\d{1,3})h\s*)?(?:(\d{1,3})m)?$/i.exec(value);
  if (!match || !match.slice(1).some(Boolean)) return null;
  const ms = Number(match[1] ?? 0) * day + Number(match[2] ?? 0) * hour + Number(match[3] ?? 0) * minute;
  const hint = match.slice(1).flatMap((part, index) => part === undefined ? [] : [`${Number(part)}${'dhm'[index]}`]).join(' ');
  return { ms, hint, rounding: match[3] !== undefined ? minute : match[2] !== undefined ? hour : day };
}

function agy(text: string, now: number): Cell[] {
  const cells = new Map<string, Cell | null>();
  let pool: Pool | undefined;
  const sections = text.split(/(Gemini Models|Claude and GPT models)/i);
  for (const section of sections.slice(1)) {
    if (/^Gemini Models$/i.test(section)) { pool = 'gemini'; continue; }
    if (/^Claude and GPT models$/i.test(section)) { pool = 'claude-gpt'; continue; }
    if (!pool) continue;
    const labels = section.split(/(Weekly|Five[- ]Hour) Limit Remaining/gi).slice(1);
    for (let i = 0; i < labels.length; i += 2) {
      const period = /^weekly$/i.test(labels[i]) ? '7d' : '5h';
      const field = labels[i + 1];
      const remaining = new RegExp(`^[\\s:|│]*${pct}\\s*%`).exec(field);
      const resets = field.match(new RegExp(datePattern, 'g'));
      const reset = resets?.length === 1 ? parseInstant(resets[0]) : null;
      const emptyReset = remaining && /^[\s|│]*(?:Resets?[ \t]*:?[ \t]*)?[\s|│]*$/i.test(field.slice(remaining[0].length));
      const id = `${pool}/${period}`;
      cells.set(id, !cells.has(id) && remaining && (reset !== null || (emptyReset && Number(remaining[1]) === 100))
        ? sample(pool, period, 100 - Number(remaining[1]), now, reset, 'usage') : null);
    }
  }
  const complete = [...cells.values()].filter((cell): cell is Cell => cell !== null);
  return complete.length === 4 ? complete : [];
}

function zonedInstant(local: string, zone: string): number | null {
  if (!zone.includes('/')) return parseInstant(`${local}${zone}`);
  const wall = parseInstant(`${local}Z`);
  if (wall === null) return null;
  try {
    const clock = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'longOffset' });
    const offsetAt = (instant: number) => clock.formatToParts(instant).find((part) => part.type === 'timeZoneName')
      ?.value.replace('GMT', '') || 'Z';
    const offsets = new Set([offsetAt(wall - day), offsetAt(wall), offsetAt(wall + day)]);
    const matches = [...offsets].map((offset) => ({ offset, time: parseInstant(`${local}${offset}`) }))
      .filter(({ time, offset }) => time !== null && offsetAt(time) === offset);
    return matches.length === 1 ? matches[0].time : null;
  } catch {
    return null;
  }
}

function claudeReset(value: string): { reset: number | null; hint: string | null; rounding: number } {
  const instant = parseInstant(value);
  if (instant !== null) return { reset: instant, hint: null, rounding: value.includes('.') ? 0 : minute };
  const match = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{1,2})(?:,? (\d{4}))?(?:,? (?:at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?(UTC|GMT|[A-Z]{2,5}|[A-Z_]{2,18}(?:\/[A-Z0-9_+-]{2,20}){1,2}|[+-]\d{2}:?\d{2})\)?)?)?$/i.exec(value);
  if (!match) return { reset: null, hint: null, rounding: 0 };
  const [, rawMonth, date, year, h, m = '00', meridiem, zone] = match;
  const month = months.findIndex((entry) => entry.toLowerCase() === rawMonth.toLowerCase()) + 1;
  const h24 = meridiem ? Number(h) % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0) : Number(h);
  const offset = /^(UTC|GMT)$/i.test(zone ?? '') ? 'Z' : zone;
  const pad = (part: string | number) => String(part).padStart(2, '0');
  if (Number(date) < 1 || Number(date) > 31 || Number(m) > 59 || h24 > 23 ||
      (meridiem && (Number(h) < 1 || Number(h) > 12))) return { reset: null, hint: null, rounding: 0 };
  const reset = year && h && offset
    ? zonedInstant(`${year}-${pad(month)}-${pad(date)}T${pad(h24)}:${m}:00`, offset) : null;
  const hint = [months[month - 1], date, year, h && `${h}:${m}${meridiem?.toUpperCase() ?? ''}`,
    h ? zone : undefined].filter(Boolean).join(' ');
  return { reset, hint: reset === null ? hint : null, rounding: minute };
}

export function parseUsage(tool: Exclude<Tool, 'codex' | 'vibe'>, raw: string, now: number): Cell[] {
  const text = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[*`]/g, '');
  if (tool === 'agy') return agy(text, now);
  const labels = tool === 'muse'
    ? [['Window', 'window'], ['Weekly', '7d']] as const
    : [['Current session', '5h'], ['Current week \\(all models\\)', '7d']] as const;
  const cells = labels.flatMap(([label, period]) => {
    const sep = '[ \\t]*[,·–—-]?[ \\t]*(?:\\r?\\n[ \\t]*)?';
    const dayPiece = tool === 'claude' ? `(?:day[ \\t]+\\d{1,3}[ \\t]+of[ \\t]+\\d{1,3}${sep})?` : '';
    const matches = [...text.matchAll(new RegExp(`^[ \\t]*${label}[ \\t]*:?[ \\t]*(?:\\r?\\n[ \\t]*)?${pct}[ \\t]*% used${sep}${dayPiece}resets?[ \\t]+([^\\r\\n]+)\\r?$`, 'gim'))];
    if (matches.length !== 1) return [];
    const [, used, resetText] = matches[0];
    if (tool === 'muse') {
      const left = resetText && countdown(resetText.trim().replace(/^in\s+/i, ''));
      const cell = left ? sample('all', period, Number(used), now, null, 'usage', left.hint, left.rounding) : null;
      return cell ? [cell] : [];
    }
    const { reset, hint, rounding } = claudeReset(resetText?.trim().replace(/^on\s+/i, '') ?? '');
    const cell = reset !== null || hint ? sample('all', period, Number(used), now, reset, 'usage', hint, rounding) : null;
    return cell ? [cell] : [];
  });
  const expected = tool === 'muse' || /^[ \t]*Current session\b/im.test(text) ? 2 : 1;
  return cells.length === expected && cells.some((cell) => cell.period === '7d') ? cells : [];
}
