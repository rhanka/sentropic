// codex. Its schemas refuse an unknown field, and its stop event needs JSON.
import { answersText, isJson, objectOf, questionsById, readCommonEvent, renderCommon, type HookAdapter, type Json } from './adapter.js';

const answers = ({ tool_name: tool, tool_input: input, tool_response: response }: Json): string | undefined => {
  if (tool !== 'request_user_input') return undefined;
  const questions = questionsById(input);
  const given = objectOf(response).answers;
  return answersText(Object.entries(isJson(given) ? given : {}).map(([id, answer]) => [questions.get(id), isJson(answer) ? answer.answers : undefined]));
};

export const codexAdapter: HookAdapter = {
  read({ payload }) {
    const event = readCommonEvent(payload, answers, () => []);
    if (event === undefined) return undefined;
    return { sessionId: String(payload.session_id ?? ''), currentFolder: String(payload.cwd ?? ''), event: event.event, steps: event.steps, ...(event.opens ? { opensIn: String(payload.cwd ?? '') } : {}) };
  },
  render: (output, event) => renderCommon(output, '{}', event),
};
