import { fields, string } from './claude-record.js';
import { ClaudeTurns } from './claude-turns.js';
import { screened } from './masking.js';
import { HEAD_BYTES, readRange, withFile, type FileIdentity } from './transcript-file.js';

export const PANE_LIMITS = { turns: 1, events: 48, ms: 100, bytes: 48 * 1024 };

export interface PaneTitle {
  sessionId: string;
  file: FileIdentity;
  end: number;
  name: string;
  custom: boolean;
}

/** A process name can belong to the previous conversation. Only a complete
 * title row on this transcript establishes ownership, even before a prompt. */
export async function readHeading(file: FileIdentity, sessionId: string, cwd: string, boundary: number,
  previous: PaneTitle | undefined, deadline: number) {
  if (!boundary || performance.now() >= deadline) return;
  return withFile(file, async (handle, size) => {
    if (size < boundary || performance.now() >= deadline) return;
    let title = previous?.sessionId === sessionId && previous.file.dev === file.dev &&
      previous.file.ino === file.ino && previous.end <= boundary ? previous : undefined;
    let prompt: string | undefined;
    const turns = new ClaudeTurns(sessionId, cwd);
    // Reserve a small suffix for renames appended beyond the head.
    const length = boundary <= PANE_LIMITS.bytes ? boundary : PANE_LIMITS.bytes - HEAD_BYTES;
    const head = await readRange(handle, 0, length);
    if (head.length !== length || performance.now() >= deadline) return;
    const first = head.toString('utf8').split('\n', PANE_LIMITS.events + 2).slice(0, -1);
    if (!first.length) return;
    let last: string[] = [];
    if (length < boundary || first.length > PANE_LIMITS.events) {
      const start = Math.max(0, boundary - HEAD_BYTES);
      const tail = length === boundary ? head.subarray(start) : await readRange(handle, start, boundary);
      if (tail.length !== boundary - start) return;
      // The first line in a suffix may be a fragment. Only the head can establish the first question.
      last = tail.toString('utf8').split('\n').slice(1, -1).slice(-8);
      first.length = Math.min(first.length, PANE_LIMITS.events - last.length);
    }
    function consider(text: string, end: number) {
      if (!text.includes('"custom-title"') && !text.includes('"ai-title"')) return;
      let row;
      try { row = fields(JSON.parse(text)); } catch { return; }
      if (row.type !== 'custom-title' && row.type !== 'ai-title') return;
      if (row.sessionId !== sessionId || (row.cwd !== undefined && row.cwd !== cwd) || row.sourceToolAssistantUUID ||
          row.agentId || row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return;
      const custom = row.type === 'custom-title';
      const name = string(custom ? row.customTitle : row.aiTitle).trim();
      if (name && (!title || (custom && !title.custom) || (custom === title.custom && end > title.end))) {
        title = { sessionId, file, end, name: screened(name), custom };
      }
    }
    let offset = 0;
    for (const text of first) {
      if (performance.now() >= deadline) return;
      const bytes = Buffer.byteLength(text) + 1;
      consider(text, offset + bytes);
      if (!prompt && text.includes('"user"') && !text.includes('<command-name>')) {
        for (const event of turns.read({ text, start: offset, bytes, oversized: false })) {
          if (event.kind === 'status' && event.data.status === 'user_message') prompt = event.data.metadata.text;
        }
      }
      offset += bytes;
    }
    offset = boundary;
    for (const text of last.reverse()) {
      if (performance.now() >= deadline) return;
      consider(text, offset);
      offset -= Buffer.byteLength(text) + 1;
    }
    if (performance.now() < deadline) return { title, prompt };
  }).catch(() => undefined);
}
