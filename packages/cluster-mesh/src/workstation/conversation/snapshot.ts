import { ClaudeTurns, type TurnEvent } from './claude-turns.js';
import { lastBoundary, MAX_SCAN_BYTES, readBack, withFile, type FileIdentity, type TranscriptLine } from './transcript-file.js';
import { fields, parseRecord, promptText } from './claude-record.js';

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
  /** Negative slice end for a split record. Its suffix has already been sent. */
  readonly prefix?: number;
  readonly partial: boolean;
  readonly skipFragment: boolean;
  readonly verified: boolean;
}

const isPrompt = (event: TurnEvent) => event.kind === 'status' && event.data.status === 'user_message';

/** Keep the most recent whole turns. Only the newest turn can force a partial page. */
export async function readPage(
  file: FileIdentity,
  sessionId: string,
  limits: PageLimits = SNAPSHOT_LIMITS,
  end?: number,
  now: () => number = performance.now.bind(performance),
  cwd?: string,
  prefix?: number,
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
    let lastComplete = 0;
    const scan = await readBack(handle, boundary, line => {
      const record = parseRecord(line, sessionId, cwd);
      if (!record && !line.oversized) return true;
      if (record) verified = true;
      lines.push(line);
      // A revisited prompt can close the previous turn, but starts no new one here.
      if (line.end === boundary && prefix !== undefined) return true;
      const content = fields(record?.message).content;
      const prompt = record?.type === 'user' &&
        !(Array.isArray(content) && content.some(block => fields(block).type === 'tool_result')) && promptText(content);
      if (prompt && !prompt.startsWith('[Request interrupted by user')) {
        lastComplete = lines.length;
        starts++;
      }
      // Even a partial page needs the prompt and visible calls of its newest turn.
      return starts < limits.turns && (!starts || lines.length < limits.events);
    }, MAX_SCAN_BYTES - (end === undefined ? size - boundary : 0), expired);
    if (expired() && !lines.length) return null;
    if (scan.before > 0 && lastComplete) lines.length = lastComplete;
    const context = lines.splice(limits.events);
    const before = context[0]?.end ?? scan.before;
    let partial = context.length > 0 || (!lastComplete && (lines.length > 0 || before > 0));
    for (const line of context.reverse()) {
      // An incomplete replay could authorize a result after the call was hidden or closed.
      if (expired()) { translator.end(); break; }
      translator.read(line);
    }
    const events: TurnEvent[] = [];
    const offsets: Pick<TranscriptPage, 'before' | 'prefix'>[] = [];
    for (const line of lines.reverse()) {
      const translated = translator.read(line);
      const kept = line.end === boundary && prefix !== undefined ? translated.slice(0, prefix) : translated;
      for (const [index, event] of kept.entries()) {
        events.push(event);
        // Count from the end. A fresh translation can gain a leading done or lose a started.
        offsets.push(index > 0 || isPrompt(event)
          ? { before: line.end, prefix: index - translated.length } : { before: line.start });
      }
    }
    let bytes = 0;
    let first = events.length;
    while (first > 0 && events.length - first < limits.events) {
      bytes += Buffer.byteLength(JSON.stringify(events[first - 1]));
      if (bytes > (limits.bytes ?? 200 * 1024)) break;
      first--;
    }
    if (first > 0) {
      const full = events.findIndex((event, index) => index >= first && isPrompt(event));
      if (full >= first) first = full;
      else partial = true;
    }
    // Resume at the first event sent. Earlier lines may be results whose calls were out of reach.
    const position = first > 0 || before > 0 ? offsets[first] : undefined;
    return { events: events.slice(first), turns: translator, fileBytes: size, boundary,
      before: position?.before ?? before, prefix: position?.prefix, partial, verified, skipFragment: false };
  });
}
