import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { Cell, Report } from './model.js';
import { parseInstant, sample } from './reports.js';

const tailSize = 256 * 1024;
/** One compacted history or a burst of tool output can push the last count out of the first tail. */
const wideTailSize = 4 * 1024 * 1024;
interface Event { time: number; cells: Cell[]; ambiguous: boolean }
const knownKinds = new Set([
  'response_item', 'token_usage_record', 'world_state', 'compacted', 'session_meta', 'turn_context',
]);
const knownEvents = new Set(['raw_response_completed', 'agent_message', 'user_message', 'item_completed']);
/** Their arguments, results and file names belong to the tools: a `limit` argument or a file named usage.ts is no report. */
const toolEvents = /^(?:exec_command|mcp_tool_call|dynamic_tool_call|patch_apply)_/;
const unavailable = (): Report => ({ issue: 'unavailable',
  unavailable: { reason: 'not-understood' } });

function event(line: string, now: number): Event | 'unknown' | 'usage' | 'answer' | 'complete' | 'no-limits' | null {
  try {
    let usage = false;
    let answer = false;
    const row = JSON.parse(line, (key, value) => {
      if (/usage|limit/i.test(key)) usage = true;
      if ((key === 'role' && value === 'assistant') ||
          (key === 'type' && (value === 'agent_message' || value === 'assistant_message'))) answer = true;
      return value;
    });
    const kind = row?.type;
    const eventKind = kind === 'event_msg' ? row.payload?.type : undefined;
    if (typeof eventKind === 'string' && toolEvents.test(eventKind)) return null;
    if (eventKind !== 'token_count') {
      if (usage && !knownKinds.has(kind) && !knownEvents.has(eventKind)) return 'unknown';
      if (kind === 'token_usage_record') return 'usage';
      if (eventKind === 'task_complete') return 'complete';
      return answer ? 'answer' : null;
    }
    // Codex counts tokens before the service has sent any limit: nothing new to read, and nothing wrong.
    // The count still carries a timestamp, and it must pass the same checks as a count with limits.
    if (typeof row.timestamp !== 'string') return 'unknown';
    const time = parseInstant(row.timestamp.replace(/(\.\d{3})\d+(?=Z|[+-])/, '$1'));
    if (time === null || time > now) return 'unknown';
    if (row.payload.rate_limits === null) return 'no-limits';
    const limits = row.payload.rate_limits;
    if (limits?.limit_id !== 'codex') return 'unknown';
    const cells = [limits.primary, limits.secondary].flatMap((slot) => {
      const period = slot?.window_minutes === 10080 ? '7d' : slot?.window_minutes === 300 ? '5h' : null;
      if (!period) return [];
      const reset = Number.isSafeInteger(slot.resets_at) && slot.resets_at > 0 && slot.resets_at <= 8_640_000_000_000
        ? slot.resets_at * 1000 : null;
      const cell = sample('all', period, slot.used_percent, time, reset, 'rollout');
      return cell ? [cell] : [];
    }).sort((a, b) => a.period.localeCompare(b.period));
    return { time, cells, ambiguous: cells.length === 0 || cells.length !== [limits.primary, limits.secondary].filter(Boolean).length ||
      cells.some((cell) => cell.reading.reset === null) || new Set(cells.map((cell) => cell.period)).size !== cells.length };
  } catch {
    return 'unknown';
  }
}

function newerEvent(latest: Event | null, next: Event): Event {
  if (!latest || next.time > latest.time) return next;
  if (next.time === latest.time && (next.ambiguous || JSON.stringify(next.cells) !== JSON.stringify(latest.cells))) {
    latest.ambiguous = true;
  }
  return latest;
}

function scanTail(text: string, now: number, latest: Event | null = null) {
  let unrecognized = false;
  let usageSeen = false;
  let answerSeen = false;
  for (const line of text.split('\n').slice(0, -1)) {
    if (!line.trim()) continue;
    const next = event(line, now);
    if (next === 'unknown' || (next === 'complete' && (usageSeen || answerSeen))) unrecognized = true;
    if (next === 'usage') {
      if (usageSeen) unrecognized = true;
      usageSeen = true;
    } else if (next === 'answer') {
      answerSeen = true;
    } else if (next === 'no-limits') {
      usageSeen = answerSeen = false;
    } else if (next && typeof next === 'object') {
      latest = newerEvent(latest, next);
      unrecognized = usageSeen = answerSeen = false;
    }
  }
  return { latest, unrecognized };
}

function report(latest: Event | null, since: number, cursor: number): Report {
  if (!latest) return { idle: true };
  if (latest.ambiguous || (latest.time < since && latest.time !== cursor)) return unavailable();
  return latest.time <= cursor ? { idle: true } : { cells: latest.cells };
}

export function parseRollouts(tails: Iterable<string>, now: number, since: number, cursor: number): Report {
  let latest: Event | null = null;
  for (const text of tails) {
    const scanned = scanTail(text, now, latest);
    if (scanned.unrecognized) return unavailable();
    latest = scanned.latest;
  }
  return report(latest, since, cursor);
}

function tail(path: string, uid: number, size: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o002) !== 0) throw new Error('Unsafe rollout');
    const start = Math.max(0, stat.size - size);
    const buffer = Buffer.alloc(stat.size - start);
    const length = readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, length).toString('utf8');
    const firstEnd = text.indexOf('\n');
    return { text: start ? text.slice(firstEnd < 0 ? text.length : firstEnd + 1) : text, trimmed: start > 0, short: length !== buffer.length };
  } finally {
    closeSync(fd);
  }
}

function directory(path: string, uid: number): boolean {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return false;
    if (stat.uid !== uid || (stat.mode & 0o002) !== 0) throw new Error('Unsafe rollout directory');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function* rolloutFiles(folder: string, uid: number, depth = 0): Iterable<{ path: string; modified: number }> {
  if (!directory(folder, uid)) return;
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (depth < 3) {
      if ((depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(name)) yield* rolloutFiles(path, uid, depth + 1);
    } else if (/^rollout-.*\.jsonl$/.test(name)) {
      const stat = lstatSync(path);
      if (stat.isFile()) yield { path, modified: stat.mtimeMs };
    }
  }
}

export function collectCodex(home: string, uid: number, now: () => number, since: number, cursor: number): Report {
  try {
    const base = join(home, '.codex');
    if (!directory(base, uid)) return { idle: true };
    const files = [...rolloutFiles(join(base, 'sessions'), uid)].sort((a, b) => b.modified - a.modified);
    let latest: Event | null = null;
    let unknownModified = -Infinity;
    for (const file of files) {
      // An older, unmodified journal cannot contain a later event or a tied event.
      if (latest && file.modified < latest.time) break;
      const read = (size: number) => {
        const { text, trimmed, short } = tail(file.path, uid, size);
        // The clock comes after the read: a running Codex can add an event while the journals are being listed.
        return { ...scanTail(text, now()), trimmed, short };
      };
      let scanned = read(tailSize);
      if (scanned.trimmed && !scanned.latest) scanned = read(wideTailSize);
      if (scanned.unrecognized || scanned.short || (scanned.trimmed && !scanned.latest)) {
        unknownModified = Math.max(unknownModified, file.modified, (scanned.latest?.time ?? 0) + 1);
      }
      if (scanned.latest) latest = newerEvent(latest, scanned.latest);
    }
    if (unknownModified > Math.max(cursor, latest?.time ?? 0)) return unavailable();
    return report(latest, since, cursor);
  } catch {
    return unavailable();
  }
}
