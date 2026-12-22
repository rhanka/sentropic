// The contract of one CLI. An adapter only translates: it never decides what is
// recorded, reads no enrolment and opens nothing. Adding a CLI is adding one
// adapter to the table of `index.ts`.
import type { HookMessageV1 } from '../wire.js';

export type Json = Readonly<Record<string, unknown>>;
export type HookEnv = Readonly<Record<string, string | undefined>>;

export interface HookStep {
  readonly moment: HookMessageV1['moment'];
  /** A function when the text must be read from a file: it runs only for an enrolled folder. */
  readonly text?: string | (() => string | undefined);
  /** Announced once in the session, for a CLI whose start event cannot carry the block. */
  readonly once?: boolean;
}
export interface HookReading {
  readonly sessionId: string;
  /** The name of the event, for a CLI whose reply repeats it. */
  readonly event?: string;
  /** The start folder, when the CLI gives it with every event. */
  readonly startFolder?: string;
  /** The session opens in this folder: it is remembered for the next events. */
  readonly opensIn?: string;
  /** The folder of the session now. It counts only when the note of its start is there but cannot be read. */
  readonly currentFolder?: string;
  readonly steps: readonly HookStep[];
  /** Prompts the CLI will send by itself later. */
  readonly scheduled?: readonly string[];
}
export interface HookOutput {
  /** For the model: the recalled block, or one line when there is none. */
  readonly block?: string;
  /** For the owner: one line. */
  readonly notice?: string;
}
export interface HookAdapter {
  /** Undefined for an event this lot does not use, or that no owner is behind. */
  read(input: { readonly payload: Json; readonly env: HookEnv }): HookReading | undefined;
  /** What this CLI expects on standard output, also when there is nothing to say. */
  render(output: HookOutput, event?: string): string;
}

export const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value.trim().length > 0 ? value : undefined);
export const objectOf = (value: unknown): Json => {
  if (typeof value !== 'string') return isJson(value) ? value : {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isJson(parsed) ? parsed : {};
  } catch {
    return {};
  }
};
export const listOf = (value: unknown): readonly Json[] => (Array.isArray(value) ? value.filter(isJson) : []);

/** One line for each answered question. A question without an answer is left out. */
export const answersText = (pairs: Iterable<readonly [question: unknown, answer: unknown, note?: unknown]>): string | undefined => {
  const lines: string[] = [];
  for (const [question, answer, note] of pairs) {
    const chosen = (Array.isArray(answer) ? answer : [answer]).map(textOf).filter((value) => value !== undefined).join(', ');
    if (chosen.length > 0) lines.push(`"${textOf(question) ?? 'Question'}" -> "${chosen}"${textOf(note) === undefined ? '' : ` (${textOf(note)})`}`);
  }
  return textOf(lines.join('\n'));
};

/** The questions of a box by their identifier, for the CLIs that answer with it. */
export const questionsById = (toolInput: unknown): ReadonlyMap<unknown, unknown> =>
  new Map(listOf(objectOf(toolInput).questions).map((entry) => [entry.id, entry.question]));

export const step = (moment: HookStep['moment'], text: unknown): readonly HookStep[] => (textOf(text) === undefined ? [] : [{ moment, text: text as string }]);

/** Claude Code, codex and Muse share the names of their events and of most fields. */
export const readCommonEvent = (payload: Json, answers: (payload: Json) => string | undefined, scheduled: (payload: Json) => readonly unknown[]):
  { readonly steps: readonly HookStep[]; readonly opens: boolean; readonly event: string; readonly scheduled: readonly string[] } | undefined => {
  if (payload.agent_id != null || payload.subagent_id != null) return undefined; // a sub-agent, not the owner's session
  const compacted = payload.source === 'compact';
  const steps = (): readonly HookStep[] | undefined => {
    switch (payload.hook_event_name) {
      case 'SessionStart': return [{ moment: compacted ? 'compacted' : 'start' }];
      case 'UserPromptSubmit': return step('owner-text', payload.prompt);
      case 'PostToolUse': return step('owner-answer', answers(payload));
      case 'Stop': return step('final-answer', payload.last_assistant_message);
      case 'SessionEnd': return [{ moment: 'end' }];
      default: return undefined;
    }
  };
  const found = steps();
  if (found === undefined) return undefined;
  return { steps: found, event: String(payload.hook_event_name), opens: payload.hook_event_name === 'SessionStart' && !compacted,
    scheduled: scheduled(payload).filter((prompt): prompt is string => textOf(prompt) !== undefined) };
};

/** The reply Claude Code, codex and Muse read at a session start and at a message of the owner. */
export const renderCommon = ({ block, notice }: HookOutput, quiet: string, event = 'SessionStart'): string => (block === undefined && notice === undefined ? quiet : JSON.stringify({
  ...(notice === undefined ? {} : { systemMessage: notice }),
  ...(block === undefined ? {} : { hookSpecificOutput: { hookEventName: event, additionalContext: block } }),
}));
