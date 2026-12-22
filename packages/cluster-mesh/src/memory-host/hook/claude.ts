// Claude Code. Its hooks receive the start folder in CLAUDE_PROJECT_DIR.
import { answersText, listOf, objectOf, readCommonEvent, renderCommon, type HookAdapter, type Json } from './adapter.js';

const answers = ({ tool_name: tool, tool_response: response }: Json): string | undefined => {
  if (tool !== 'AskUserQuestion') return undefined;
  const { answers: given, annotations } = objectOf(response);
  const noteOf = (question: string): Json => objectOf(objectOf(annotations)[question]);
  return answersText(Object.entries(objectOf(given)).filter(([question]) => noteOf(question).unanswered !== true)
    .map(([question, answer]) => [question, answer, noteOf(question).notes]));
};

/** Jobs run by the CLI submit their prompt like the owner does: it declares them at each stop, and when it makes one. */
const scheduled = (payload: Json): readonly unknown[] => [
  ...listOf(payload.session_crons).map((job) => job.prompt),
  ...(payload.tool_name === 'ScheduleWakeup' || payload.tool_name === 'CronCreate' ? [objectOf(payload.tool_input).prompt] : []),
];

export const claudeAdapter: HookAdapter = {
  read({ payload, env }) {
    // Set to 1 when a person is at the terminal; `claude -p` and background sessions are not.
    if ((env.CLAUDE_CODE_SESSION_ATTENDED ?? '1') !== '1') return undefined;
    const event = readCommonEvent(payload, answers, scheduled);
    if (event === undefined || !env.CLAUDE_PROJECT_DIR) return undefined;
    return { sessionId: String(payload.session_id ?? ''), startFolder: env.CLAUDE_PROJECT_DIR, event: event.event, steps: event.steps, scheduled: event.scheduled };
  },
  render: (output, event) => renderCommon(output, '', event),
};
