import { ClaudeTurns, type TurnEvent } from './claude-turns.js';
import { lastBoundary, MAX_SCAN_BYTES, readBack, withFile, type FileIdentity, type TranscriptLine } from './transcript-file.js';
import { fields, parseRecord, promptText, type Fields } from './claude-record.js';

export interface PageLimits {
  readonly turns: number;
  readonly events: number;
  readonly ms: number;
  readonly bytes?: number;
}

export const SNAPSHOT_LIMITS: PageLimits = { turns: 20, events: 480, ms: 100, bytes: 200 * 1024 };
export interface TranscriptPage {
  readonly events: readonly TurnEvent[];
  readonly turns: ClaudeTurns;
  readonly fileBytes: number;
  readonly boundary: number;
  readonly before: number;
  /** If a boundary splits one record, revisit only the prefix not yet returned. */
  readonly prefix?: number;
  readonly partial: boolean;
  readonly skipFragment: boolean;
  readonly verified: boolean;
}

/** Keep the most recent whole turns. Only the newest turn can force a partial page. */
export async function readPage(
  file: FileIdentity,
  sessionId: string,
  limits: PageLimits = SNAPSHOT_LIMITS,
  end?: number,
  now: () => number = performance.now.bind(performance),
  cwd?: string,
  prefix?: number,
  observe?: (record: Fields) => boolean,
): Promise<TranscriptPage | null> {
  const deadline = now() + limits.ms;
  const expired = () => now() >= deadline;
  return withFile(file, async (handle, size) => {
    if (end !== undefined && end > size) return null;
    const boundary = end ?? await lastBoundary(handle, size, expired);
    const translator = new ClaudeTurns(sessionId, cwd);
    if (boundary === null) {
      if (expired()) return null;
      return { events: [], turns: translator, fileBytes: size, boundary: size, before: size - MAX_SCAN_BYTES,
        partial: true, skipFragment: true, verified: false };
    }
    const lines: TranscriptLine[] = [];
    let starts = 0;
    let verified = false;
    let atStart = false;
    let lastComplete = 0;
    let looking = !!observe;
    let inspected = 0;
    const scan = await readBack(handle, boundary, line => {
      const record = parseRecord(line, sessionId, cwd, marker => {
        if (looking) looking = !!observe?.(marker);
      });
      if (!record && !line.oversized) return true;
      if (record) verified = true;
      // A summary can look past the current prompt for the last model. Keep
      // those older lines out of the translated page and never cross a gap.
      inspected++;
      if (looking) looking = !!record && !!observe?.(record);
      if (starts >= limits.turns) return looking && inspected < limits.events;
      lines.push(line);
      const content = fields(record?.message).content;
      atStart = record?.type === 'user' &&
        !(Array.isArray(content) && content.some(block => fields(block).type === 'tool_result')) &&
        !!promptText(content) && !promptText(content)?.startsWith('[Request interrupted by user');
      if (atStart) {
        lastComplete = lines.length;
        starts++;
      }
      return (starts < limits.turns || looking) && inspected < limits.events;
    }, MAX_SCAN_BYTES - (end === undefined ? size - boundary : 0), expired);
    if (expired() && !lines.length) return null;
    if (scan.before > 0 && lastComplete) lines.length = lastComplete;
    let before = lines.at(-1)?.start ?? scan.before;
    if (scan.before === 0) before = 0;
    let partial = !!scan.fragment || (!lastComplete && !atStart && lines.length > 0) || (before > 0 && !lines.length);
    const events: TurnEvent[] = [];
    const offsets: TranscriptLine[] = [];
    for (const line of lines.reverse()) {
      const translated = translator.read(line);
      for (const event of line.end === boundary && prefix !== undefined ? translated.slice(0, prefix) : translated) {
        events.push(event);
        offsets.push(line);
      }
    }
    let bytes = 0;
    let first = events.length;
    while (first > 0 && events.length - first < limits.events) {
      bytes += Buffer.byteLength(JSON.stringify(events[first - 1]));
      if (bytes > (limits.bytes ?? 200 * 1024)) break;
      first--;
    }
    let remaining: number | undefined;
    if (first > 0) {
      const full = events.findIndex((event, index) => index >= first &&
        event.kind === 'status' && event.data.status === 'user_message');
      if (full >= first) first = full;
      else partial = true;
      const line = offsets[first];
      if (line && line === offsets[first - 1]) {
        before = line.end;
        remaining = first - offsets.indexOf(line);
      } else if (line) before = line.start;
    }
    return { events: events.slice(first), turns: translator, fileBytes: size, boundary, before,
      prefix: remaining, partial, verified, skipFragment: false };
  });
}
