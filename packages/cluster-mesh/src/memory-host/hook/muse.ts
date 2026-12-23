// Muse. Its events have the names of Claude Code; its question box can answer by itself.
import { answersText, listOf, objectOf, questionsById, readCommonEvent, renderCommon, type HookAdapter, type Json } from './adapter.js';

const answers = ({ tool_name: tool, tool_input: input, tool_response: response }: Json): string | undefined => {
  const result = objectOf(response);
  // `timed_out` and `aborted` hold no word of the owner, whatever answers they carry.
  if (tool !== 'request_user_input' || result.status !== 'answered') return undefined;
  const questions = questionsById(input);
  return answersText(listOf(result.answers).map((entry) => [questions.get(entry.id), entry.selected_label]));
};

const scheduled = (payload: Json): readonly unknown[] => (payload.tool_name === 'cron_create' ? [objectOf(payload.tool_input).prompt] : []);

export const museAdapter: HookAdapter = {
  read({ payload }) {
    const event = readCommonEvent(payload, answers, scheduled);
    if (event === undefined) return undefined;
    return { sessionId: String(payload.session_id ?? ''), currentFolder: String(payload.cwd ?? ''), event: event.event, steps: event.steps, scheduled: event.scheduled, ...(event.opens ? { opensIn: String(payload.cwd ?? '') } : {}) };
  },
  render: (output, event) => renderCommon(output, '', event),
};
