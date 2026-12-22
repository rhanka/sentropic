// Vibe. It has no compaction event, so the block is given when a session opens.
import { answersText, listOf, objectOf, step, textOf, type HookAdapter, type HookStep, type Json } from './adapter.js';

const toolOf = (payload: Json): string => String(payload.tool_name ?? '').split('.').pop()!;

const answers = (payload: Json): string | undefined => {
  const result = objectOf(payload.tool_output);
  if (toolOf(payload) !== 'ask_user_question' || payload.tool_status !== 'success' || result.cancelled === true) return undefined;
  return answersText(listOf(result.answers).map((entry) => [entry.question, entry.answer]));
};

const stepsOf = (payload: Json): readonly HookStep[] | undefined => {
  switch (payload.hook_event_name) {
    case 'session_start': return [{ moment: 'start' }];
    // `context` is a wake-up: a process that ended, a subscription, another session.
    case 'pre_agent': return payload.input_kind === 'user' ? step('owner-text', payload.prompt) : [];
    case 'post_tool': return step('owner-answer', answers(payload));
    case 'post_agent': return step('final-answer', payload.response_text);
    case 'session_end': return [{ moment: 'end' }];
    default: return undefined;
  }
};

export const vibeAdapter: HookAdapter = {
  read({ payload }) {
    // Null for the owner's session. A sub-agent has a parent; an absent field proves nothing.
    if (payload.parent_session_id !== null) return undefined;
    const steps = stepsOf(payload);
    if (steps === undefined) return undefined;
    const prompt = payload.hook_event_name === 'post_tool' && toolOf(payload) === 'cron' ? textOf(objectOf(payload.tool_input).prompt) : undefined;
    return { sessionId: String(payload.session_id ?? ''), currentFolder: String(payload.cwd ?? ''), steps, ...(prompt === undefined ? {} : { scheduled: [prompt] }),
      ...(payload.hook_event_name === 'session_start' ? { opensIn: String(payload.cwd ?? '') } : {}) };
  },
  render: ({ block, notice }) => (block === undefined && notice === undefined ? '' : JSON.stringify({
    ...(notice === undefined ? {} : { system_message: notice }),
    ...(block === undefined ? {} : { hook_specific_output: { additional_context: block } }),
  })),
};
