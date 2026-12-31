import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { day, type Cell, type Report } from './model.js';
import { parseInstant, sample } from './reports.js';

const tailSize = 256 * 1024;
interface Event { time: number; cells: Cell[]; ambiguous: boolean }

function event(line: string, now: number): Event | null {
  try {
    const row = JSON.parse(line);
    if (row?.type !== 'event_msg' || row.payload?.type !== 'token_count' || typeof row.timestamp !== 'string') return null;
    const time = parseInstant(row.timestamp.replace(/(\.\d{3})\d+(?=Z|[+-])/, '$1'));
    const limits = row.payload.rate_limits;
    if (time === null || time > now || !limits || (limits.limit_id != null && limits.limit_id !== 'codex')) return null;
    const cells = [limits.primary, limits.secondary].flatMap((slot) => {
      const period = slot?.window_minutes === 10080 ? '7d' : slot?.window_minutes === 300 ? '5h' : null;
      if (!period) return [];
      const reset = Number.isSafeInteger(slot.resets_at) && slot.resets_at > 0 && slot.resets_at <= 8_640_000_000_000
        ? slot.resets_at * 1000 : null;
      const cell = sample('all', period, slot.used_percent, time, reset, 'rollout');
      return cell ? [cell] : [];
    }).sort((a, b) => a.period.localeCompare(b.period));
    return cells.length ? { time, cells, ambiguous: new Set(cells.map((cell) => cell.period)).size !== cells.length } : null;
  } catch {
    return null;
  }
}

export function parseRollouts(tails: Iterable<string>, now: number, since: number, cursor: number): Report {
  let latest: Event | null = null;
  for (const tail of tails) {
    for (const line of tail.split('\n').slice(0, -1)) {
      const next = event(line, now);
      if (!next) continue;
      if (!latest || next.time > latest.time) latest = next;
      else if (next.time === latest.time && (next.ambiguous || JSON.stringify(next.cells) !== JSON.stringify(latest.cells))) latest.ambiguous = true;
    }
  }
  if (!latest) return { idle: true };
  if (latest.time < since || latest.ambiguous) return { issue: 'unavailable' };
  return latest.time <= cursor ? { idle: true } : { cells: latest.cells };
}

function tail(path: string, uid: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid) return '';
    const start = Math.max(0, stat.size - tailSize);
    const buffer = Buffer.alloc(stat.size - start);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start)).toString('utf8');
    return start ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

function directory(path: string, uid: number): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o022) === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function* rolloutTails(home: string, uid: number, now: number): Iterable<string> {
  const root = join(home, '.codex', 'sessions');
  if (!directory(join(home, '.codex'), uid) || !directory(root, uid)) return;
  let files = 0;
  for (let offset = -1; offset <= 31; offset++) {
    const [year, month, date] = new Date(now - offset * day).toISOString().slice(0, 10).split('-');
    const folder = join(root, year, month, date);
    if (!directory(join(root, year), uid) || !directory(join(root, year, month), uid) || !directory(folder, uid)) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
      if (++files > 128) throw new Error('Rollout scan limit');
      yield tail(join(folder, entry.name), uid);
    }
  }
}

export function collectCodex(home: string, uid: number, now: number, since: number, cursor: number): Report {
  try {
    return parseRollouts(rolloutTails(home, uid, now), now, since, cursor);
  } catch {
    return { issue: 'unavailable' };
  }
}
