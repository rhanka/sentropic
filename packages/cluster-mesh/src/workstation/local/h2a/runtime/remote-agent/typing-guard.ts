import { createHash } from "node:crypto";
import type { Adapter, Binding, Cli, Root } from "../../../../conversation/adapters/contract.js";
import { createRegistry, readRoot } from "../../../../conversation/adapters/registry.js";
import { findClaudeSession, type ClaudeSession } from "../../../../conversation/claude-session.js";
import { readPage } from "../../../../conversation/snapshot.js";
import { waiting } from "../../../../conversation/wait-notices.js";
import { captureShareIdentity } from "./launch-share.js";
import { TERMINAL_INPUT_MAX_BYTES } from "./types.js";

/** Why nothing was typed. The site passes these codes to the page as they are. */
export type TypingRefusal = "question-open" | "session-busy" | "state-unknown" | "text-not-plain" | "text-left";

/** What a person typed: a key, a Return, or a text that a check must let through. */
export type TypedKind = "key" | "return" | "text";

/** Space then Escape, as the page sends it to stop Claude. In another tool, a space can choose a line of a menu. */
export const PAGE_STOP = " \x1b";

/**
 * Arrows and other cursor or function keys, focus and mouse reports, alone or
 * repeated. Neither a paste mark nor any form of Return is among them.
 */
const KEYS = /^(?:\x1b(?:\[(?:\d{1,2}(?:;\d{1,2})?)?[A-DFHIOPQRSZ~]|\[<\d+;\d+;\d+[Mm]|O[A-DFHPQRS]))+$/;

/**
 * The page cuts a long text in records of at most TERMINAL_INPUT_MAX_BYTES,
 * and a little before in the middle of a character. From this size on, a
 * record can be the start of a longer text.
 */
const CUT_BYTES = TERMINAL_INPUT_MAX_BYTES - 3;

export function typedKind(text: string): TypedKind {
  if (text === "\r" || text === "\n") return "return";
  return Array.from(text).length === 1 || KEYS.test(text) ? "key" : "text";
}

/** This record can be the first part of a longer text. */
export function mayBeCut(text: string): boolean {
  return Buffer.byteLength(text) >= CUT_BYTES;
}

/**
 * One line that Codex, Vibe and Muse take as a message and nothing else: no
 * control or line sign, no command or shortcut sign first, and no last word
 * that can hold a list open, because Return would take the first line of it.
 */
export function plainLine(text: string): boolean {
  return !mayBeCut(text) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) &&
    /[^\s\p{Cf}]/u.test(text) && !/^[\s\p{Cf}]*[/!@#$?]/u.test(text) &&
    !/(?:^|[^\p{L}\p{N}])[@$]\S*\s*$/u.test(text);
}

/** The terminal of the channel, as the native host named it when it opened. */
export interface TypingTarget {
  readonly sid: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly pid?: number;
  readonly shareRevision?: string;
}

export type TypingState = { readonly refused: TypingRefusal } | {
  readonly refused?: undefined;
  /** The last user message of the conversation, empty before the first one. Absent: not known. */
  readonly last?: string;
};

export interface TypingStatePorts {
  /** This is the conversation of the owner's agreement, in a version that the readers were tested with. */
  installed(target: TypingTarget, binding: Binding): Promise<boolean>;
  readonly adapterFor?: (tool: Cli) => Promise<Adapter | null>;
  readonly inspect?: typeof readRoot;
  readonly findClaude?: (pid: number) => Promise<ClaudeSession | null>;
}

/** Longer than this, the answer is no: a person waits, and the state gets old. */
export const TYPING_CHECK_MS = 2_000;

/** Their question is not told apart from a turn that runs, so only a finished turn lets a text through. */
const LINE_TOOLS: ReadonlySet<Cli | null> = new Set<Cli>(["codex", "vibe", "muse"]);

const UNKNOWN: TypingState = { refused: "state-unknown" };

/**
 * What the agreed conversation does right now. Every doubt is "state-unknown":
 * another process or conversation, several of them loaded, no proof, too slow.
 */
export function createTypingState({ installed, adapterFor = createRegistry(), inspect = readRoot,
  findClaude = pid => findClaudeSession(pid, { env: process.env }) }: TypingStatePorts) {
  /** Only an open question refuses. What cannot be read changes nothing for Claude. */
  async function readClaude({ pid }: TypingTarget): Promise<TypingState> {
    const session = pid ? await findClaude(pid) : null;
    if (!session) return {};
    if (waiting(session)) return { refused: "question-open" };
    if (!session.transcript) return { last: "" };
    const page = await readPage(session.transcript, session.sessionId, undefined, undefined, undefined, session.cwd);
    const prompts = page?.verified ? page.events.filter(event => event.kind === "status" && event.data.status === "user_message") : [];
    return { last: prompts.at(-1)?.turnId };
  }

  // Not `probeRoot`: it does not hand on `alone`. The digest of the agreement
  // covers the terminal process and every field of the binding.
  async function prove(target: TypingTarget, root: Root, adapter: Adapter, prior: Binding | null, signal: AbortSignal) {
    const found = await adapter.probe(root, prior, signal);
    if (found.state !== "bound" || found.alone !== true || found.binding.cli !== adapter.cli) return null;
    const live = await inspect(root.sid, root.identity, root.pid);
    if (live?.start !== root.start || live.uid !== root.uid) return null;
    return await installed(target, found.binding) && !signal.aborted ? found.binding : null;
  }

  async function read(target: TypingTarget, tool: Cli, signal: AbortSignal): Promise<TypingState> {
    const { sid, pid, shareRevision } = target;
    if (!LINE_TOOLS.has(tool) || !pid || !shareRevision) return UNKNOWN;
    const root = await inspect(sid, captureShareIdentity(target, shareRevision), pid);
    const adapter = await adapterFor(tool);
    if (!root || adapter?.cli !== tool) return UNKNOWN;
    const binding = await prove(target, root, adapter, null, signal);
    if (!binding) return UNKNOWN;
    const source = await adapter.open(binding, signal);
    try {
      const { items } = await source.snapshot();
      // The state is read last: it is the one that gets old.
      const { state } = await source.summary();
      if (!await prove(target, root, adapter, binding, signal)) return UNKNOWN;
      // A reader that lost its file gives one gap and nothing else.
      if (items.some(item => item.kind === "gap")) return UNKNOWN;
      if (state === "idle") return { last: items.filter(item => item.kind === "user").at(-1)?.key ?? "" };
      return state === "waiting" ? { refused: "question-open" } : state === "busy" ? { refused: "session-busy" } : UNKNOWN;
    } finally {
      void source.close().catch(() => undefined);
    }
  }

  return (target: TypingTarget, tool: Cli): Promise<TypingState> => new Promise(resolve => {
    const abort = new AbortController();
    const end = (state: TypingState) => {
      clearTimeout(late);
      resolve(state);
      abort.abort();
    };
    const claude = tool === "claude";
    const late = setTimeout(() => end(claude ? {} : UNKNOWN), TYPING_CHECK_MS);
    (claude ? readClaude(target) : read(target, tool, abort.signal)).then(end, () => end(claude ? {} : UNKNOWN));
  });
}

export type TypingVerdict = { readonly refused: TypingRefusal } | {
  readonly refused?: undefined;
  /** This text already waits in the input line: answer as if it was typed, and type nothing. */
  readonly waits?: boolean;
  /** What became of the bytes: about to leave, applied by the host, or refused by it. */
  note(step: "writing" | "applied" | "refused"): void;
};

/** `chat`: the page says that these bytes are a message of the chat, or its Return. */
export type TypingGuard = (target: TypingTarget, text: string, chat: boolean) => Promise<TypingVerdict>;

export interface TypingGuardPorts {
  /** The tool of the owner's agreement. Null: it covers no conversation. Undefined: it cannot be read. */
  agreed(target: TypingTarget): Cli | null | undefined;
  readonly state: (target: TypingTarget, tool: Cli) => Promise<TypingState>;
}

/** Asked before a person's bytes leave for a terminal: before a text, and again before its Return. */
export function createTypingGuard({ agreed, state }: TypingGuardPorts): TypingGuard {
  /**
   * Per terminal, the text whose Return was not applied. Nobody erases it: a
   * key would go to the question that is open. So the same text is not typed
   * twice, and another one is not joined to it.
   */
  const left = new Map<string, { readonly text: string; readonly last?: string }>();
  /** Terminals where the next record can be the end of a refused long text. */
  const cut = new Set<string>();

  return async (target, text, chat) => {
    const tool = agreed(target);
    const lines = tool === undefined || LINE_TOOLS.has(tool);
    const id = JSON.stringify([target.sid, target.generation, target.incarnation]);
    const typed = typedKind(text);
    const kind = chat && typed === "key" ? "text" : typed;
    // Its end can start with a tab or a line feed, never with another control sign.
    const rest = cut.delete(id) && !/^(?![\t\n])\p{Cc}/u.test(text);
    if (lines && mayBeCut(text)) cut.add(id);
    if (rest) return { refused: "text-not-plain" };
    // Without `chat`, only a text for one of the three tools and its Return are looked at.
    if (!chat && (!lines || kind === "key" || (kind === "return" && !left.has(id)))) {
      return { note(step) { if (step === "applied") left.delete(id); } };
    }
    if (lines && kind === "text" && !plainLine(text)) return { refused: text === PAGE_STOP ? "state-unknown" : "text-not-plain" };
    const now = tool ? await state(target, tool) : UNKNOWN;
    if (now.refused) return { refused: now.refused };
    if (kind === "return") return { note(step) { if (step === "applied") left.delete(id); } };
    const { last } = now;
    const digest = createHash("sha256").update(text).digest("hex");
    const prior = left.get(id);
    // A new user message took the text with it.
    if (prior && last !== undefined && prior.last === last) {
      if (prior.text === digest) return { waits: true, note() {} };
      if (lines) return { refused: "text-left" };
    }
    return { note(step) {
      // Kept before the bytes leave: without an answer from the host, they can be in the line.
      // Only Claude gets a text in several records: its parts are typed each time.
      if (step === "writing" && !mayBeCut(text)) left.set(id, { text: digest, last });
      else if (step !== "applied") left.delete(id);
    } };
  };
}
