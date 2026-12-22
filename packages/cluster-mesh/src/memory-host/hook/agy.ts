// agy. Its start event cannot add context, so the block goes with the first
// model call of the first turn. Its stop event has no text: the final answer is
// read from the end of the transcript, only once the folder is known as enrolled.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { objectOf, textOf, type HookAdapter, type HookStep, type Json } from './adapter.js';

const TAIL_BYTES = 1_048_576;

const tailOf = (file: string): string | undefined => {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return undefined;
    const tail = Buffer.alloc(Math.min(stats.size, TAIL_BYTES));
    const read = readSync(fd, tail, 0, tail.length, stats.size - tail.length);
    return tail.toString('utf8', 0, read);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
};

/** The last step, when it is an answer of the model without a tool call. Anything else is not a final answer. */
const finalAnswer = (file: string): string | undefined => {
  const last = objectOf(tailOf(file)?.trimEnd().split('\n').pop());
  const calls = Array.isArray(last.tool_calls) ? last.tool_calls.length : 0;
  return last.type === 'PLANNER_RESPONSE' && last.source === 'MODEL' && calls === 0 ? textOf(last.content) : undefined;
};

const stepsOf = (payload: Json): readonly HookStep[] | undefined => {
  switch (payload.hookEventName) {
    case 'SessionStart': return [];
    case 'PreInvocation':
      return payload.invocationNum === 0 && textOf(payload.lastUserInput) !== undefined
        ? [{ moment: 'start', once: true }, { moment: 'owner-text', text: payload.lastUserInput as string }] : undefined;
    case 'Stop': {
      const file = textOf(payload.transcriptPath);
      // A sub-agent has no input of the owner. The other reasons are a cancellation, an error or a limit.
      return file !== undefined && textOf(payload.lastUserInput) !== undefined && payload.terminationReason === 'NO_TOOL_CALL'
        ? [{ moment: 'final-answer', text: () => finalAnswer(file) }] : undefined;
    }
    default: return undefined;
  }
};

export const agyAdapter: HookAdapter = {
  read({ payload }) {
    const steps = stepsOf(payload);
    return steps && { sessionId: String(payload.conversationId ?? ''), steps, ...(payload.hookEventName === 'SessionStart' ? { opensIn: String(payload.cwd ?? '') } : {}) };
  },
  render: ({ block, notice }) => JSON.stringify(block === undefined && notice === undefined ? {} : { injectSteps: [
    ...(notice === undefined ? [] : [{ systemMessage: { systemMessage: '', metadata: { user_markdown: notice } } }]),
    ...(block === undefined ? [] : [{ systemMessage: { systemMessage: block } }]),
  ] }),
};
