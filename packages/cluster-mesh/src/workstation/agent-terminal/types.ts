// SPDX-License-Identifier: Apache-2.0
/** Types shared by the parts of `stp`: session, hands, approval, terminal, models, memory, messages. */
import type { LoopBudget } from './repeat/budget.js';

export type Verdict = { allow: boolean; space: Preview['space']; network: boolean; gitWrite: boolean };

/** `text` goes to the model. The loop host masks known secret forms in it before anyone receives it. */
export type HandResult = { status: 'ok' | 'error' | 'interrupted'; text: string; truncated: boolean; exitCode?: number };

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
  asks: 'nothing' | 'edit' | 'external' | 'command';
  /** What the call requests. The verdict states what the owner grants. */
  space: 'closed' | 'host';
  network: boolean;
  gitWrite: boolean;
  /** Set when the call cannot be accepted, with the reason for the model. Nobody is asked and nothing runs. */
  refusal?: string;
  /** Set by the loop host before `ask`: "all edits of this turn" lasts as long as this value. */
  turn?: string;
};

/** Shows the changes of a call that already ran in memory. True when they may be written, once. */
export type Confirm = (change: Required<Pick<Preview, 'target' | 'detail' | 'diff'>>, signal: AbortSignal) => Promise<boolean>;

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
  run(args: object, verdict: Verdict, signal: AbortSignal, confirm?: Confirm): Promise<HandResult>;
  /** The same hand without any write to disk, for every turn that the owner did not type. */
  scratch?: Hand;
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
  commands: 'offline bash' | 'sandboxed shell' | 'off';
  /** For a conductor only. `seat` is null when it is not known; `everyMinutes` is 0 when the loop is stopped. */
  conductor?: Spent & { seat: boolean | null; everyMinutes: number };
};

/** Model calls and their tokens. */
export type Spent = { requests: number; input: number; output: number };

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
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean; unfinished?: true; truncated?: true };
/** `model` is the author of an assistant message. */
export type SessionMessage =
  | { role: 'user' | 'assistant'; content: string | readonly SessionBlock[]; model?: string }
  | { role: 'peer'; content: string; origin: Extract<TurnOrigin, { from: 'messages' }>; model?: never };

export type MailKey = { box: string; from: string; id: string };
export type SendIntent = { type: 'send-intent'; attempt: string; to: string; text: string };
export type MailState = {
  received: ReadonlySet<string>;
  pending: readonly PeerMessage[];
  displayed: ReadonlySet<string>;
  uncertain: readonly SendIntent[];
};
/** Who asked for a turn, when it is not the owner. Earlier journals did not record the mailbox. */
export type TurnOrigin = { from: 'loop' } | { from: 'schedule' } | { from: 'messages'; messages: readonly { id: string; from: string; box?: string }[] };
/** The journal stores the instruction and UTC deadline. Only a live keyboard can arm the timer. */
export type Schedule = { minutes: number; instruction: string; next: number; last?: TurnEnd['status'] | 'pending' };
/** One message with another session, from the journal. `at` is in milliseconds. */
export type Exchange = { way: 'in'; id: string; peer: string; at: number } | { way: 'out'; peer: string; at: number; attempt?: string };

/** What a conductor did, to be counted by the hour. `at` is in milliseconds. */
export type Work = { at: number; turns: number; sent: number; tokens: number; attempt?: string };

/** Usage recorded in session journals. Null means the measurement is unavailable. */
export type Usage = {
  input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null;
  costUsd: number | null; rounds: number | null;
};

/** One line of the journal. */
export type SessionRecord =
  | { type: 'open'; id: string; folder: string; conductor?: true }
  | { type: 'switch'; model: string }
  | { type: 'schedule'; plan: Schedule | null }
  | { type: 'tick'; next: number }
  | { type: 'usage'; requested: string; observed: string | null; usage: Usage }
  | { type: 'prompt'; turn: string; text: string; origin?: TurnOrigin }
  /** Address under which the other sessions reach this run. */
  | { type: 'address'; instance: string; since?: number }
  | { type: 'received'; message: PeerMessage }
  | { type: 'displayed' | 'handled'; key: MailKey }
  | SendIntent
  | { type: 'send-cancelled'; attempt: string }
  | { type: 'sent'; attempt: string; envelopeId: string }
  | { type: 'sent'; to: string; text: string } // Earlier journals counted dispatch before sending.
  /** One model call, for a conductor only: a line when it starts, then its tokens. */
  | ({ type: 'spent' } & Spent)
  | { type: 'reply'; model: string; content: readonly SessionBlock[] }
  | { type: 'intent'; callId: string; name: string }
  | { type: 'outcome'; callId: string; name: string; result: HandResult }
  | { type: 'end'; status: TurnEnd['status']; cause?: string }
  | { type: 'compact'; summary: string; covered: number };

export interface Session {
  readonly id: string;
  readonly schedule: Schedule | null;
  readonly loopBudget: LoopBudget;
  /** Real path of the repository root. */
  readonly folder: string;
  /** Calls whose effects are unknown after a crash. They are shown, never run again. */
  readonly unknownEffects: readonly { callId: string; name: string }[];
  /** Conversation rebuilt from the journal. Roles alternate and every tool call has its result. */
  history(): readonly SessionMessage[];
  mail(): MailState;
  exchanges(): readonly Exchange[];
  /** The last hour, for a conductor: also in the other conversations of this folder. */
  work(): readonly Work[];
  /** Addresses of the runs of this session, with the start of each, in milliseconds. */
  addresses(): readonly { instance: string; since: number }[];
  /** Last selection or reply, null when there is none. */
  lastModel(): string | null;
  turnCount?(): number;
  /** Number of the last failed turn omitted from replay, or zero. */
  lastSkippedTurn?(): number;
  /** On disk when it settles. A rejection means that no further effect may start. */
  append(record: SessionRecord): Promise<void>;
  /** Releases the writer lock. */
  close(): Promise<void>;
}

export type SessionRow = {
  id: string;
  folder: string;
  /** First words of the first prompt. */
  title: string;
  /** ISO 8601. */
  updatedAt: string;
  model: string | null;
  turns: number;
  hasOwnerMessage?: boolean;
  /** Another stp writes in it now. */
  busy: boolean;
  conductor: boolean;
};

export interface SessionStore {
  /** Without `id`: a new session. With `id`: that session, repaired, with this process as its only writer. */
  /** A session of a conductor is continued by a conductor only, and the other way round. */
  open(id?: string, conductor?: boolean): Promise<Session>;
  /** Sessions of the current folder, latest first. */
  list(): Promise<SessionRow[]>;
}

/** `text` is the final answer. `cause` is a sentence for the owner when the status is not `done`. */
export type TurnEnd = { status: 'done' | 'stopped' | 'failed'; text: string; cause?: string };

/** Loop host: what the terminal drives. */
export interface Loop {
  /** Never rejects. After `stopped` or `failed`, the next turn continues the same conversation. */
  turn(text: string, origin?: TurnOrigin): Promise<TurnEnd>;
  /** Stops the reply, the question or the command. */
  stop(): void;
  model(): ModelRow;
  /** Between two turns only. Keeps the conversation. */
  useModel(row: ModelRow): void;
  compact(focus?: string): Promise<TurnEnd>;
  /** Stops the turn, then closes the session. */
  close(): Promise<void>;
}

export type ModelRow = {
  /** Name sent to the gateway and typed after `/model`. */
  id: string;
  provider: string;
  /** `answers`: the model only answers text. `login`: the account needs a key. */
  state: 'ready' | 'answers' | 'login' | 'down';
  /** Tokens, from the catalog. */
  contextWindow: number;
  /** Tokens, from the catalog; null when unknown. */
  maxOutput: number | null;
  /** Cause shown to the owner when the state is not `ready`. */
  note?: string;
};

export interface ModelAccess {
  /** Endpoint without a final slash; `/v1/messages` is added to it. The token goes in `x-api-key`. */
  ensure(): Promise<{ endpoint: string; token: string; expires?: number }>;
  /** Said once after each `ensure`, when its call has ended: a gateway of stp rests when none runs for a while. */
  models(): Promise<ModelRow[]>;
  stop(): Promise<void>;
}

export interface MemoryClient {
  /** Memory recalled for a session that opens, or null. Untrusted text. */
  start(id: string): Promise<string | null>;
  /** Records an owner text or a final answer. Gives the memory recalled for an owner text, or null. */
  said(id: string, who: 'owner' | 'final', text: string): Promise<string | null>;
}

/** Shown as coming from another agent, never as the owner. `verified`: signed by a valid key of `from`, for this session. */
export type PeerMessage = MailKey & { at: string; text: string; verified: boolean };

/** The seat of conductor of this folder. */
export type Seat = { mine: boolean; holder: string | null; until: string | null };

/** A running session of any CLI, for `/sessions`. `name` is what `/send` accepts. */
export type PeerSession = { name: string; cli: string; folder: string | null };

export interface MessageClient {
  count(seen?: ReadonlySet<string>): Promise<number>;
  /** `earlier`: older addresses of this session. Their boxes are read too, from the given moment. */
  read(earlier?: readonly { instance: string; since: number }[], seen?: ReadonlySet<string>,
    identified?: (instance: string, since: number) => Promise<void>): Promise<PeerMessage[]>;
  seat(): Promise<Seat>;
  send(to: string, text: string): Promise<string>;
  sessions(): Promise<PeerSession[]>;
}
