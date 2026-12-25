import type { ChatEvent, Fields } from '../../../src/ui/chat/reader.ts';

/** Records one turn as the site sends it: ordered by `sequence`, from 1. */
export function tape(streamId: string) {
  const events: ChatEvent[] = [];
  const emit = (type: string, data: Fields) => { events.push({ type, streamId, sequence: events.length + 1, data } as ChatEvent); };
  return {
    events, emit,
    user(content: string) {
      emit('status', { state: 'user_message', message: { id: streamId + '-prompt', role: 'user', content, createdAt: '2026-12-23T22:00:00.000Z' } });
    },
    words(text: string) { for (const delta of text.match(/\S+\s*/gu) ?? []) emit('content_delta', { delta }); },
    tool(tool_call_id: string, name: string, args: object, output?: string, status = 'completed') {
      emit('tool_call_start', { tool_call_id, name, args: '' });
      emit('tool_call_delta', { tool_call_id, delta: JSON.stringify(args) });
      if (output !== undefined) emit('tool_call_result', { tool_call_id, result: { status, output } });
    },
    done(finishReason = 'stop') { emit('done', { finishReason }); },
  };
}

/** « Weekly sales chart », the example of the Astra prototype: text, files, a failed test, its correction. */
export function weeklyReport(streamId = 'weekly') {
  const turn = tape(streamId);
  turn.user('Fix the weekly total and show me the chart.');
  turn.words('The export skips Monday. I’ll check the input and fix the date range.');
  turn.tool('data', 'Read', { file_path: 'data/sales.csv' }, 'day,total\nmonday,142');
  turn.tool('fix', 'Edit', { file_path: 'src/weekly.ts', old_string: 'rows.slice(-6)', new_string: 'rows.slice(-7)' }, 'OK');
  turn.words('The seven days add up to 1,284 sales.');
  turn.tool('test', 'Bash', { command: 'make test-export REPORT=weekly' }, 'Expected 6 points, received 7', 'failed');
  turn.words('One test still expects six points.');
  turn.tool('pass', 'Bash', { command: 'make test-export REPORT=weekly' }, '3 passed · 0 failed');
  turn.words('All three checks passed.');
  turn.done();
  return turn.events;
}

/** « Save the report », the example that waits for the person. `ask`: what its request says instead. */
export function saveReport(ask: Fields = {}, example?: { prompt: string; reply: string }) {
  const turn = tape('report');
  turn.user(example?.prompt ?? 'Save the chart in the reports folder.');
  turn.words(example?.reply ?? 'I’ve prepared the chart. I need your permission to save a new file.');
  turn.emit('status', {
    state: 'approval_required', displayId: 'save', toolName: 'Write', toolCallId: 'save', detail: 'Create the weekly sales chart?',
    target: 'reports/weekly.svg', scope: 'reports/', argsDigest: 'example', expiresAt: Date.now() + 30 * 86_400_000, ...ask,
  });
  return turn.events;
}

/** The same events in the shape of an older page: no `sequence`, no date. */
export const pageOf = (events: readonly ChatEvent[]) =>
  events.map(({ type, streamId, data }) => ({ streamId, eventType: type, data }));
