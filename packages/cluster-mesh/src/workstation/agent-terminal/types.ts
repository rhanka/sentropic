/** Types shared by the parts of `stp`: session, hands, approval, terminal, models, memory, messages. */

export type Verdict = { allow: boolean; space: 'closed' | 'outside'; network: boolean; gitWrite: boolean };

/** `text` goes to the model. The loop host masks known secret forms in it before anyone receives it. */
export type HandResult = { status: 'ok' | 'error' | 'interrupted'; text: string; truncated: boolean; logFile?: string };

/** What a call would do, computed without any effect. */
export type Preview = {
  /** Name of the hand. */
  hand: string;
  /** First word of the line on screen: `read`, `search`, `edit`, `run`. */
  verb: string;
  /** Path, searched text, or the exact and complete command. A command is never shortened. */
  target: string;
  /** Short rest of the line: `1-180`, `6 files`, `+3 -1`. */
  detail?: string;
  /** Unified diff of an edit or a creation. */
  diff?: string;
  /** Question to ask. `nothing`: list, read, search, fixed git forms. */
  asks: 'nothing' | 'edit' | 'command';
  /** What the call requests. The verdict states what the owner grants. */
  space: 'closed' | 'outside';
  network: boolean;
  gitWrite: boolean;
  /** Set when the call cannot be accepted, with the reason for the model. Nobody is asked and nothing runs. */
  refusal?: string;
  /** Set by the loop host before `ask`: "all edits of this turn" lasts as long as this value. */
  turn?: string;
};

export interface Hand {
  name: string;
  /** Text for the model. */
  description: string;
  /** JSON Schema of the arguments, `type: 'object'` at its root. */
  schema: object;
  /** Largest size of `HandResult.text`, in UTF-8 bytes. */
  resultBytes: number;
  /** Arguments come from the model and are not validated. A wrong argument gives a `refusal`. */
  preview(args: object): Promise<Preview>;
  /** Errors are results, never exceptions. After an abort it settles in 2 seconds, with `interrupted`. */
  run(args: object, verdict: Verdict, signal: AbortSignal): Promise<HandResult>;
}

export interface Approver {
  /** Called for every call without `refusal`, reads included: the rule for "without a question" lives here.
   *  An abort gives a verdict with `allow: false`. */
  ask(preview: Preview, signal: AbortSignal): Promise<Verdict>;
}

/** `progress` is a wait that the terminal may replace or drop; every other line stays on screen. */
export type LineKind = 'assistant' | 'tool' | 'diff' | 'progress' | 'notice' | 'warning' | 'error' | 'memory' | 'message';

export type Status = {
  folder: string;
  branch: string | null;
  model: string;
  memory: 'on' | 'off';
  /** Unread messages; null when the message service does not answer. */
  messages: number | null;
  commands: 'closed space' | 'refused';
};

export interface Screen {
  /** `text` can hold several lines. */
  line(kind: LineKind, text: string): void;
  status(status: Status): void;
}

/** `thinking` carries the signature that some providers need back; it is given only to the model that wrote it. */
export type SessionBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'tool_use'; id: string; name: string; input: object }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean };
/** `model` is the author of an assistant message. */
export type SessionMessage = { role: 'user' | 'assistant'; content: string | readonly SessionBlock[]; model?: string };
