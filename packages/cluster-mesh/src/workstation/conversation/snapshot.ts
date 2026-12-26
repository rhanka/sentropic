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
  /** Revisit a prompt for its preceding done, or replay an over-limit row from the same context. */
  readonly prefix?: 'prompt' | { readonly from: number; readonly remaining: number };
  readonly partial: boolean;
  /** No progress this read. Retry the same position, including any split. */
  readonly retry?: true;
  readonly skipFragment: boolean;
  readonly verified: boolean;
  /** Already screened text from the bounded pane read, before the wire page cut. */
  readonly summaryEvents?: readonly TurnEvent[];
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
  prefix?: TranscriptPage['prefix'],
  observe?: (record: Fields) => boolean,
): Promise<TranscriptPage | null> {
  const deadline = now() + limits.ms;
  const expired = () => now() >= deadline;
  return withFile(file, async (handle, size) => {
    if (end !== undefined && end > size) return null;
    const boundary = end ?? await lastBoundary(handle, size, expired);
    const translator = new ClaudeTurns(sessionId, cwd);
    let verified = false;
    // Preserve the translator's screening state for live rows, but send no uncertain suffix.
    const defer = (): TranscriptPage => ({ events: [], turns: translator, fileBytes: size,
      boundary: boundary ?? size, before: boundary ?? size, prefix, partial: true, retry: true,
      skipFragment: boundary === null, verified });
    if (boundary === null) return defer();
    const lines: TranscriptLine[] = [];
    const split = prefix === 'prompt' ? undefined : prefix;
    let starts = 0;
    let lastComplete = 0;
    let looking = !!observe;
    let inspected = 0;
    let afterEnd = 0;
    let newestPrompt: number | undefined;
    const scan = await readBack(handle, boundary, line => {
      const record = parseRecord(line, sessionId, cwd, marker => {
        if (looking) looking = !!observe?.(marker);
      });
      if (!record && !line.oversized) return true;
      if (record) verified = true;
      // A summary can look past the current prompt for the last model. Keep
      // those older lines out of the translated page and never cross a gap.
      inspected++;
      if (looking) looking = !!record && !!observe?.(record) && inspected < limits.events;
      if (!split && starts >= limits.turns) return looking;
      lines.push(line);
      // A revisited prompt can close the previous turn, but starts no new one here.
      if (line.end === boundary && prefix === 'prompt') return true;
      const content = fields(record?.message).content;
      const prompt = record?.type === 'user' &&
        !(Array.isArray(content) && content.some(block => fields(block).type === 'tool_result')) && promptText(content);
      if (record?.type === 'system' || (prompt && prompt.startsWith('[Request interrupted by user'))) {
        afterEnd = lines.length - 1;
      } else if (prompt) {
        newestPrompt ??= line.start;
        lastComplete = lines.length;
        starts++;
      }
      if (split) return line.start > split.from;
      if (observe) return (looking || starts < limits.turns) && inspected < limits.events;
      // Even a partial page needs the prompt and visible calls of its newest turn.
      return starts < limits.turns && (!starts || lines.length < limits.events);
    }, MAX_SCAN_BYTES - (end === undefined ? size - boundary : 0), expired);
    if (expired() && (split || !verified)) return defer();
    if (split && scan.before !== split.from) return null;
    // Without the prompt, leave the interrupted turn (including its done) for the older scan.
    if (!split && scan.before > 0) lines.length = lastComplete || afterEnd || lines.length;
    let missingContext = !split && scan.before > 0 && !lastComplete && !afterEnd;
    const from = newestPrompt ?? lines.at(-1)?.start ?? scan.before;
    const context = lines.splice(limits.events);
    // Even an empty page must leave any deferred turn for the next read.
    let before = context[0]?.end ?? (scan.before ? from : 0);
    let partial = context.length > 0 || (!lastComplete && (lines.length > 0 || before > 0));
    for (const line of context.reverse()) {
      // An incomplete replay could authorize a result after the call was hidden or closed.
      if (expired()) {
        if (split) return defer();
        translator.end();
        missingContext = true;
        break;
      }
      await translator.readAsync(line);
    }
    const newest = lines[0];
    const events: TurnEvent[] = [];
    const rows: { line: TranscriptLine; first: number; after: number }[] = [];
    for (const line of lines.reverse()) {
      const translated = await translator.readAsync(line);
      if (line.end === boundary) {
        if (prefix === 'prompt') translated.pop();
        else if (split) {
          if (translated.length <= split.remaining) return null;
          translated.length = split.remaining;
        }
      }
      if (!translated.length) continue;
      rows.push({ line, first: events.length, after: events.length + translated.length });
      for (const event of translated) events.push(event);
    }
    function pageStart(end: number, floor = 0) {
      let bytes = 0;
      let first = end;
      while (first > floor && end - first < limits.events) {
        bytes += Buffer.byteLength(JSON.stringify(events[first - 1]));
        if (bytes > (limits.bytes ?? 200 * 1024)) break;
        first--;
      }
      return first;
    }
    let first = pageStart(events.length);
    if (first > 0) {
      const full = events.findIndex((event, index) => index >= first && isPrompt(event));
      if (full >= first) first = full;
      else partial = true;
    }
    // Resume at the first event sent. Earlier lines may be results whose calls were out of reach.
    const index = rows.findIndex(row => row.after > first);
    const row = rows[index];
    let next: TranscriptPage['prefix'];
    if (!observe && missingContext && newest && newest.end < boundary) {
      // An ignored tail can push calls or a text marker outside the scan. Skip just that tail.
      before = newest.end;
      first = events.length;
    } else if (row && (first || before)) {
      if (isPrompt(events[first]!)) next = 'prompt';
      else if (missingContext && row.line.end < boundary) first = row.after;
      else if (first > row.first) {
        // Keep the row together unless even an empty page cannot hold it.
        if (row.after < events.length && pageStart(row.after, row.first) === row.first) first = row.after;
        else if (missingContext && expired()) return defer();
        else next = { from, remaining: first - row.first };
      }
      before = next ? row.line.end : row.line.start;
      if (first === row.after) before = rows[index + 1]?.line.start ?? row.line.end;
    }
    return { events: events.slice(first), turns: translator, fileBytes: size, boundary,
      ...(observe && first ? { summaryEvents: events } : {}),
      before, prefix: next, partial, verified, skipFragment: false };
  });
}
