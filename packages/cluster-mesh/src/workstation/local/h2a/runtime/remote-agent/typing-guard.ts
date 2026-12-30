import { createHash } from "node:crypto";
import { readdir, readFile, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Adapter, Binding, Cli, Root } from "../../../../conversation/adapters/contract.js";
import { createRegistry, readRoot } from "../../../../conversation/adapters/registry.js";
import { findClaudeSession, type ClaudeSession } from "../../../../conversation/claude-session.js";
import { readPage } from "../../../../conversation/snapshot.js";
import { identifyFile } from "../../../../conversation/transcript-file.js";
import { waiting } from "../../../../conversation/wait-notices.js";
import { captureShareIdentity } from "./launch-share.js";
import { transcriptProof } from "./resume-shares.js";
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

/** Focus and mouse reports: a terminal sends them by itself, and they change nothing in the input line. */
const REPORTS = /^(?:\x1b\[(?:[IO]|<\d+;\d+;\d+[Mm]))+$/;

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
  /** Its newest turn. A long turn pushes its own user message out of the page that is read. */
  readonly turn?: string;
};

export interface TypingStatePorts {
  /** This is the conversation of the owner's agreement, in a version that the readers were tested with. */
  installed(target: TypingTarget, binding: Binding): Promise<boolean>;
  /** The proof of the Claude conversation in the owner's agreement, when it holds one. */
  readonly claudeProof?: (target: TypingTarget) => string | undefined;
  readonly adapterFor?: (tool: Cli) => Promise<Adapter | null>;
  readonly inspect?: typeof readRoot;
  readonly findClaude?: (pid: number) => Promise<ClaudeSession | null>;
}

/** Longer than this, the answer is no: a person waits, and the state gets old. */
export const TYPING_CHECK_MS = 2_000;

/** Their question is not told apart from a turn that runs, so only a finished turn lets a text through. */
const LINE_TOOLS: ReadonlySet<Cli | null> = new Set<Cli>(["codex", "vibe", "muse"]);

const UNKNOWN: TypingState = { refused: "state-unknown" };

const LINE_PROGRAM = /^(?:codex|muse-bin-.+|vibe-rs)(?: \(deleted\))?$/;

/**
 * Claude reads the keys of this terminal: it is in the foreground, and none of
 * the three tools started it. The agreement can still name the tool that ran
 * here before. Every doubt is false.
 */
export function createClaudeInFront(findClaude: (pid: number) => Promise<ClaudeSession | null>, proc = "/proc") {
  async function stat(pid: number) {
    const raw = await readFile(join(proc, String(pid), "stat"), "utf8");
    const [, parent, group, , tty, foreground] = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return { parent: Number(parent), group, tty, foreground };
  }
  async function look({ pid }: TypingTarget): Promise<boolean> {
    const session = pid ? await findClaude(pid) : null;
    if (!pid || !session) return false;
    const { tty } = await stat(pid);
    const claude = await stat(session.pid);
    if (!tty || tty === "0" || claude.tty !== tty || claude.group !== claude.foreground) return false;
    let current = session.pid;
    for (let steps = 0; current !== pid; steps++) {
      if (steps > 64 || current <= 1) return false;
      current = (await stat(current)).parent;
      if (LINE_PROGRAM.test(basename(await readlink(join(proc, String(current), "exe"))))) return false;
    }
    return true;
  }
  return (target: TypingTarget): Promise<boolean> => new Promise(resolve => {
    const late = setTimeout(() => resolve(false), TYPING_CHECK_MS);
    void look(target).catch(() => false).then(answer => { clearTimeout(late); resolve(answer); });
  });
}

/** Where Claude keeps the transcripts of this folder, also before the first message of the session. */
async function transcriptFolder({ pid, cwd, seatDir, transcript }: ClaudeSession): Promise<string> {
  if (transcript) return dirname(transcript.path);
  const own = seatDir ?? /(?:^|\0)CLAUDE_CONFIG_DIR=([^\0]+)/.exec(await readFile(`/proc/${pid}/environ`, "utf8"))?.[1];
  return join(own ?? join(homedir(), ".claude"), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

/**
 * The identifier of the agreed session. A proof that no longer matches is not
 * enough to say that another one is open: the file of the same session can be
 * replaced. So the file that still matches is looked for, by name and identity
 * only. Undefined: not found.
 */
async function agreedSession(session: ClaudeSession, proof: string): Promise<string | undefined> {
  if (transcriptProof(session) === proof) return session.sessionId;
  const folder = await transcriptFolder(session);
  for (const name of await readdir(folder)) {
    const sessionId = basename(name, ".jsonl");
    if (sessionId === name || sessionId === session.sessionId) continue;
    const transcript = await identifyFile(join(folder, name)).catch(() => null);
    if (transcript && transcriptProof({ ...session, sessionId, transcript }) === proof) return sessionId;
  }
}

/**
 * What the agreed conversation does right now. Every doubt is "state-unknown":
 * another process or conversation, several of them loaded, no proof, too slow.
 */
export function createTypingState({ installed, claudeProof, adapterFor = createRegistry(), inspect = readRoot,
  findClaude = pid => findClaudeSession(pid, { env: process.env }) }: TypingStatePorts) {
  /** The session of each proof already found: it stays known when its file goes. */
  const sessions = new Map<string, string>();

  /** Only an open question or another open conversation refuses. What cannot be read changes nothing for Claude. */
  async function readClaude(target: TypingTarget): Promise<TypingState> {
    const session = target.pid ? await findClaude(target.pid) : null;
    if (!session) return {};
    const proof = claudeProof?.(target);
    if (proof) {
      const agreed = sessions.get(proof) ?? await agreedSession(session, proof).catch(() => undefined);
      if (agreed) sessions.set(proof, agreed);
      if (agreed && agreed !== session.sessionId) return UNKNOWN;
    }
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
      if (state === "idle") return { last: items.filter(item => item.kind === "user").at(-1)?.key ?? "", turn: items.at(-1)?.turn };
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
  /** Claude runs in this terminal now, whatever tool the agreement names. */
  readonly claudeInFront?: (target: TypingTarget) => Promise<boolean>;
}

/** A text that was typed and did not appear in the conversation yet. */
interface Left {
  readonly text: string;
  readonly last?: string;
  readonly turn?: string;
  readonly shareRevision?: string;
  /** Its Return was not applied: the next one is checked. */
  readonly awaits: boolean;
  /** The same text came again, and was answered without typing. */
  readonly again: boolean;
}

/** Asked before a person's bytes leave for a terminal: before a text, and again before its Return. */
export function createTypingGuard({ agreed, state, claudeInFront }: TypingGuardPorts): TypingGuard {
  /**
   * Per terminal, the last text typed. Nobody erases it: a key would go to the
   * question that is open. So the same text is not typed twice, and another one
   * is not joined to it. For the three tools an applied Return proves nothing:
   * only the conversation does, because a side chat or a menu can take both.
   */
  const left = new Map<string, Left>();
  /** Terminals where the next record can be the end of a refused long text. */
  const cut = new Set<string>();
  /**
   * Terminals where the last text was not typed whole. Its Return can already
   * be on its way: alone, it would send a part of the text or answer a menu.
   */
  const broken = new Set<string>();

  return async (target, text, chat) => {
    const tool = agreed(target);
    const lines = tool === undefined || LINE_TOOLS.has(tool);
    const id = JSON.stringify([target.sid, target.generation, target.incarnation]);
    const typed = typedKind(text);
    const kind = chat && typed === "key" ? "text" : typed;
    // As without an agreement: only a chat message needs the agreed conversation.
    if (lines && !chat && kind !== "key" && await claudeInFront?.(target)) return { note() {} };
    /** The conversation took the text. For the three tools, a doubt means that it did not. */
    const taken = (prior: Left, now: { readonly last?: string; readonly turn?: string }) => {
      if (!lines) return now.last === undefined || now.last !== prior.last;
      // A new agreement can name the same messages in another way.
      if (prior.shareRevision !== target.shareRevision) return !prior.awaits;
      return now.last ? now.last !== prior.last : now.turn !== undefined && now.turn !== prior.turn;
    };
    // Its end can start with a tab or a line feed, never with another control sign.
    const rest = text !== "\r" && cut.delete(id) && !/^(?![\t\n])\p{Cc}/u.test(text);
    if (lines && mayBeCut(text)) cut.add(id);
    // Until the text leaves for the terminal: any check from here on can refuse it.
    if (rest || (lines && kind === "text")) broken.add(id);
    else if (lines && kind === "return" && broken.delete(id)) return { refused: "text-left" };
    if (rest) return { refused: "text-not-plain" };
    // Without `chat`, only a text for one of the three tools and its Return are looked at.
    if (!chat && (!lines || kind === "key" || (kind === "return" && !left.get(id)?.awaits))) {
      const forgets = !lines || (kind === "key" && !REPORTS.test(text));
      return { note(step) {
        if (step !== "applied" || !forgets) return;
        left.delete(id);
        broken.delete(id);
      } };
    }
    if (lines && kind === "text" && !plainLine(text)) return { refused: text === PAGE_STOP ? "state-unknown" : "text-not-plain" };
    const now = tool ? await state(target, tool) : UNKNOWN;
    if (now.refused) return { refused: now.refused };
    const prior = left.get(id);
    const gone = prior !== undefined && taken(prior, now);
    if (kind === "return") {
      // The text already left the input line: this Return would act on something else.
      if (lines && prior?.awaits && gone) {
        left.delete(id);
        return { refused: "state-unknown" };
      }
      return { note(step) {
        if (step !== "applied") return;
        if (!lines) left.delete(id);
        else if (prior) left.set(id, { ...prior, awaits: false });
      } };
    }
    const digest = createHash("sha256").update(text).digest("hex");
    if (prior && !gone) {
      if (prior.text === digest && !(lines && prior.again)) {
        return { waits: true, note(step) {
          if (step !== "writing") return;
          broken.delete(id);
          if (lines) left.set(id, { ...prior, awaits: true, again: true });
        } };
      }
      if (lines) return { refused: "text-left" };
    }
    const { last, turn } = now;
    return { note(step) {
      if (step === "writing") broken.delete(id);
      // Kept before the bytes leave: without an answer from the host, they can be in the line.
      // Only Claude gets a text in several records: its parts are typed each time.
      if (step === "writing" && !mayBeCut(text)) {
        left.set(id, { text: digest, last, turn, shareRevision: target.shareRevision, awaits: true, again: false });
      }
      else if (step !== "applied") left.delete(id);
    } };
  };
}
