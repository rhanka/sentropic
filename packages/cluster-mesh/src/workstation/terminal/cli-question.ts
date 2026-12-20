/**
 * CLI question detection for the Portfolios pane (inc5-6).
 *
 * A CLI that asks its user something stops working until it gets an answer:
 * Claude Code's AskUserQuestion, a permission or confirmation prompt, a trust
 * or authentication screen, a one-time code (2FA). The pane shows such a
 * session at the most severe decision level (red, "all blocked").
 *
 * The detection reads the CURRENT SCREEN of the session, rebuilt from its PTY
 * output in a headless terminal, and only its last lines. It never writes to
 * the session: the watcher reads output as a plain observer (no controller
 * lease, no terminal reply). The cost is bounded: a session whose output did
 * not move since the previous read costs nothing, and at most
 * `CLI_QUESTION_MAX_CHUNKS` chunks / `CLI_QUESTION_MAX_TAIL_BYTES` bytes are
 * played into the headless screen per read.
 *
 * The flag lifts as soon as the screen no longer shows the question.
 */
import { detectHostModal, paneHasBlockingActivity, type HostModal } from "./modal-detectors.js";
import { loadHeadlessTerminal, type HeadlessCtor } from "./screen-shadow.js";

export type CliQuestionCli = "claude" | "codex" | "agy" | "gemini" | "muse" | "unknown";
export type CliQuestionKind = "question" | "permission" | "human-action";

export type CliQuestion = Readonly<{
  cli: CliQuestionCli;
  kind: CliQuestionKind;
  /** One-line question text, at most 160 characters. */
  text: string;
  /** Named host modal code, when the screen matched a named detector. */
  code?: string | undefined;
}>;

/** Lines of the bottom of the screen inspected for a question. */
export const CLI_QUESTION_SCREEN_LINES = 40;
/** Longest tail of raw output played into a fresh headless screen. */
export const CLI_QUESTION_MAX_TAIL_BYTES = 96 * 1024;
/** Most chunks read back for one session in one poll. */
export const CLI_QUESTION_MAX_CHUNKS = 512;
/** One read that takes longer is dropped (the session keeps its last result). */
export const CLI_QUESTION_READ_TIMEOUT_MS = 300;

const OPTION_RE = /^\s*([❯›>●▶*]\s*)?(\d{1,2})[.)]\s+(\S.*)$/;
const SEPARATOR_RE = /^[\s─━═╌┄\-_]+$/;
const TAB_BAR_RE = /[☐☑✔✓]|^\s*←|→\s*$/;
const CONFIRM_FOOTER_RE =
  /\b(?:enter|return)\s+(?:to\s+)?(?:select|confirm|continue|submit)\b|\besc(?:ape)?\s+(?:to\s+)?(?:cancel|exit|back|dismiss)\b|↑\/↓|\barrow\s+keys\b|tab\/arrow|\bnavigate\b|\(esc\)/i;
const CLAUDE_ASK_RE = /^\s*(?:[❯›>]\s*)?\d+\.\s+(?:Type something\.?|Chat about this)\s*$/;
const PERMISSION_TEXT_RE =
  /\b(?:do\s+you\s+want\s+to|would\s+you\s+like\s+to|allow(?:\s+execution)?|proceed|permission|approve|apply\s+this\s+change|run\s+(?:this|the\s+following)\s+command|make\s+(?:this|these|the\s+following)\s+edits?)\b/i;
const PERMISSION_OPTION_RE = /^(?:yes\b|no\b|allow\b|deny\b|reject\b|approve\b|always\b|don'?t\s+allow)/i;
const HUMAN_ACTION_RE =
  /(?:\b(?:enter|type|provide|input)\s+(?:the\s+|your\s+|a\s+)?(?:one[- ]time\s+(?:password|code)|OTP|2FA|two[- ]factor|verification|authentication|security|MFA)\b(?:\s+code)?[^\n]{0,80}|\b(?:one[- ]time\s+password|OTP|2FA|MFA)\s*(?:code)?\s*:)\s*$/i;

function stripFrame(line: string): string {
  return line
    .replace(/^\s*[│┃║|]\s?/, "")
    .replace(/\s?[│┃║|]\s*$/, "")
    .replace(/\s+$/, "");
}

function bottomLines(screen: string, count = CLI_QUESTION_SCREEN_LINES): string[] {
  const lines = screen.split(/\r?\n/).map(stripFrame);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.slice(-count);
}

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function fingerprintCli(region: string): CliQuestionCli {
  if (/Type something\.|Chat about this|tell Claude\b|Claude Code/i.test(region)) return "claude";
  if (/tell Codex\b|\bCodex\b|\(y\)\s*$|Press enter to confirm or esc to cancel/im.test(region)) {
    return "codex";
  }
  if (/Allow execution of|suggest changes|Gemini/i.test(region)) return "gemini";
  if (/Antigravity|\bagy\b/i.test(region)) return "agy";
  if (/\bMuse\b|Mistral Vibe/i.test(region)) return "muse";
  return "unknown";
}

function cliOfProfile(profile: string | undefined): CliQuestionCli | undefined {
  switch (profile) {
    case "claude":
    case "codex":
    case "agy":
    case "gemini":
    case "muse":
      return profile;
    default:
      return undefined;
  }
}

/** True when an active composer (input line) sits below `fromIdx`. */
function composerBelow(lines: readonly string[], fromIdx: number): boolean {
  for (let i = fromIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*[❯›>]\s*$/.test(line)) return true;
    if (/^\s*[❯›>]\s+(?!\d{1,2}[.)]\s)\S/.test(line)) return true;
  }
  return false;
}

/**
 * The question asked by a numbered choice list drawn at the bottom of the
 * screen, with a selection marker on one option (`❯ 1.`, `› 1.`, `● 1.`).
 */
function detectChoiceQuestion(lines: readonly string[]): {
  text: string;
  kind: CliQuestionKind;
  region: string;
} | undefined {
  // Last option block: options numbered from 1, the selection marker on one.
  let lastOptionIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (OPTION_RE.test(lines[i]!)) {
      lastOptionIdx = i;
      break;
    }
  }
  if (lastOptionIdx < 0) return undefined;
  const options: Array<{ idx: number; n: number; marked: boolean; label: string }> = [];
  for (let i = lastOptionIdx; i >= 0 && lastOptionIdx - i <= 30; i -= 1) {
    const m = OPTION_RE.exec(lines[i]!);
    if (!m) continue;
    options.unshift({ idx: i, n: Number(m[2]), marked: m[1] !== undefined, label: m[3]!.trim() });
    if (Number(m[2]) === 1) break;
  }
  if (options.length < 2 || options[0]!.n !== 1) return undefined;
  for (let k = 1; k < options.length; k += 1) {
    if (options[k]!.n !== options[k - 1]!.n + 1) return undefined;
  }
  if (!options.some((o) => o.marked)) return undefined;
  // Bottom of the screen: few lines after the last option, no composer, no work.
  const after = lines.slice(lastOptionIdx + 1).filter((l) => l.trim() !== "");
  if (after.length > 8) return undefined;
  if (composerBelow(lines, lastOptionIdx + 1)) return undefined;
  if (paneHasBlockingActivity(after.join("\n"))) return undefined;

  const firstIdx = options[0]!.idx;
  // Question text: the paragraph right above the first option.
  const para: string[] = [];
  let i = firstIdx - 1;
  while (i >= 0 && lines[i]!.trim() === "") i -= 1;
  for (; i >= 0 && para.length < 4; i -= 1) {
    const line = lines[i]!;
    if (line.trim() === "") break;
    if (SEPARATOR_RE.test(line) || TAB_BAR_RE.test(line)) break;
    para.unshift(line.trim());
  }
  let text = oneLine(para.join(" "));
  if (!text.includes("?")) {
    // The question may sit above a detail paragraph (Codex: question, reason,
    // command): lead with it.
    for (let j = firstIdx - 1; j >= 0 && firstIdx - j <= 14; j -= 1) {
      const line = lines[j]!;
      if (SEPARATOR_RE.test(line) && line.trim() !== "") break;
      if (/\?\s*$/.test(line)) {
        text = oneLine(`${line.trim()} ${text}`);
        break;
      }
    }
  }
  const region = lines.slice(Math.max(0, firstIdx - 6)).join("\n");
  const isAsk = lines.slice(firstIdx).some((l) => CLAUDE_ASK_RE.test(l));
  const footer = CONFIRM_FOOTER_RE.test(lines.slice(firstIdx).join("\n"));
  const permissionLike =
    PERMISSION_TEXT_RE.test(text) ||
    options.filter((o) => PERMISSION_OPTION_RE.test(o.label)).length >= 2;
  // A plain numbered list in agent output is not a prompt: require a
  // question, a prompt footer or the AskUserQuestion entries.
  if (!isAsk && !footer && !/\?\s*$/.test(text) && !permissionLike) return undefined;
  return {
    text: text || options.find((o) => o.marked)?.label || "",
    kind: isAsk ? "question" : permissionLike ? "permission" : "question",
    region,
  };
}

/**
 * Detect a question a CLI is waiting on, from its current screen. Pure and
 * side-effect free; `profile` is the host CLI when known.
 */
export function detectCliQuestion(screen: string, profile?: string): CliQuestion | undefined {
  const lines = bottomLines(screen);
  if (lines.length === 0) return undefined;
  const bottom = lines.join("\n");
  const knownCli = cliOfProfile(profile);

  // Human action: a one-time code / 2FA prompt on the last line.
  const lastLine = lines[lines.length - 1]!;
  if (HUMAN_ACTION_RE.test(lastLine)) {
    return {
      cli: knownCli ?? fingerprintCli(bottom),
      kind: "human-action",
      text: oneLine(lastLine),
    };
  }

  const choice = detectChoiceQuestion(lines);
  if (choice) {
    return {
      cli: knownCli ?? fingerprintCli(choice.region),
      kind: choice.kind,
      text: choice.text,
    };
  }

  // Named host modals (trust, hooks, permission, update, authentication…).
  let modal: HostModal | undefined;
  try {
    modal = detectHostModal(bottom, profile);
  } catch {
    modal = undefined;
  }
  if (modal) {
    const human =
      modal.code === "cli-auth-required" ||
      modal.code === "agy-auth-required" ||
      modal.code === "cli-account-mismatch";
    return {
      cli: knownCli ?? fingerprintCli(bottom),
      kind: human ? "human-action" : "permission",
      text: oneLine(modal.reason),
      ...(modal.code !== undefined ? { code: modal.code } : {}),
    };
  }
  return undefined;
}

/** Human name of a CLI, for the Décisions zone. */
export function cliQuestionLabel(cli: CliQuestionCli): string {
  switch (cli) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "agy":
      return "agy";
    case "gemini":
      return "Gemini";
    case "muse":
      return "Muse";
    default:
      return "CLI";
  }
}

type HeadlessTerminal = {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: {
    readonly active: {
      readonly viewportY: number;
      getLine(y: number): { translateToString(trim?: boolean): string } | undefined;
    };
  };
  write(data: string, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
};

type WatchedSession = {
  incarnation: string;
  seq: number;
  term: HeadlessTerminal;
  result: CliQuestion | undefined;
};

export type CliQuestionReplayChunk = {
  readonly seq: number;
  readonly data: string;
};

export type CliQuestionReplay = {
  readonly chunks: readonly CliQuestionReplayChunk[];
  readonly latestSeq: number;
  readonly incarnation: string;
};

export type CliQuestionSessionInput = {
  readonly id: string;
  readonly incarnation: string;
  readonly latestSeq: number;
  readonly status: string;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly profile?: string | undefined;
};

export type CliQuestionReader = (id: string, afterSeq: number) => Promise<CliQuestionReplay>;

/** A read-only output reader of one host, opened for one background poll. */
export type CliQuestionHostReader = {
  readOutput(id: string, afterSeq: number): Promise<CliQuestionReplay>;
  close(): void;
};

/** Cut a raw tail at a safe boundary (line start, else escape start). */
function boundedTail(raw: string, maxBytes: number): string {
  if (raw.length <= maxBytes) return raw;
  const cut = raw.slice(raw.length - maxBytes);
  const nl = cut.indexOf("\n");
  if (nl >= 0 && nl < 4096) return cut.slice(nl + 1);
  const esc = cut.indexOf("\x1b");
  return esc >= 0 ? cut.slice(esc) : cut;
}

/**
 * Keeps one headless screen per running session and refreshes it from the
 * output read since the previous poll. Read-only: it only calls `read`.
 */
export class CliQuestionWatcher {
  readonly #sessions = new Map<string, WatchedSession>();
  readonly #maxChunks: number;
  readonly #maxTailBytes: number;
  readonly #readTimeoutMs: number;
  readonly #headlessCtor: HeadlessCtor | undefined;
  #stats = { reads: 0, chunks: 0, bytes: 0 };

  constructor(
    opts: {
      maxChunks?: number;
      maxTailBytes?: number;
      readTimeoutMs?: number;
      headlessCtor?: HeadlessCtor;
    } = {},
  ) {
    this.#maxChunks = opts.maxChunks ?? CLI_QUESTION_MAX_CHUNKS;
    this.#maxTailBytes = opts.maxTailBytes ?? CLI_QUESTION_MAX_TAIL_BYTES;
    this.#readTimeoutMs = opts.readTimeoutMs ?? CLI_QUESTION_READ_TIMEOUT_MS;
    this.#headlessCtor = opts.headlessCtor;
  }

  #boundedRead(read: CliQuestionReader, id: string, afterSeq: number): ReturnType<CliQuestionReader> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("cli-question read timeout")), this.#readTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([read(id, afterSeq), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /** Cumulated read volume, for cost checks. */
  stats(): Readonly<{ reads: number; chunks: number; bytes: number }> {
    return { ...this.#stats };
  }

  async poll(
    sessions: readonly CliQuestionSessionInput[],
    read: CliQuestionReader,
  ): Promise<Map<string, CliQuestion>> {
    const out = new Map<string, CliQuestion>();
    const alive = new Set<string>();
    const running = sessions.filter((s) => s.status === "running");
    for (const s of running) alive.add(s.id);
    // Sessions are read side by side: one slow host costs one read timeout.
    await Promise.all(
      running.map(async (s) => {
        try {
          const result = await this.#pollOne(s, read);
          if (result) out.set(s.id, result);
        } catch {
          // A slow or unreadable session keeps its last result this round.
          const kept = this.#sessions.get(s.id);
          if (kept?.incarnation === s.incarnation && kept.result) out.set(s.id, kept.result);
        }
      }),
    );
    for (const [id, watched] of this.#sessions) {
      if (alive.has(id)) continue;
      watched.term.dispose();
      this.#sessions.delete(id);
    }
    return out;
  }

  dispose(): void {
    for (const watched of this.#sessions.values()) watched.term.dispose();
    this.#sessions.clear();
  }

  #inFlight: Promise<void> | undefined;
  #latest = new Map<string, { incarnation: string; question: CliQuestion }>();

  /**
   * Start a background poll (one at a time) and return at once: the snapshot
   * that asks is never delayed by a slow session. Readers are opened for the
   * poll only, then closed.
   */
  schedule(
    sessions: ReadonlyArray<CliQuestionSessionInput & { readonly socketPath: string }>,
    open: (socketPath: string) => Promise<CliQuestionHostReader>,
  ): void {
    if (this.#inFlight) return;
    const run = async (): Promise<void> => {
      const readers = new Map<string, CliQuestionHostReader | undefined>();
      try {
        for (const socketPath of new Set(sessions.map((s) => s.socketPath))) {
          try {
            readers.set(socketPath, await open(socketPath));
          } catch {
            readers.set(socketPath, undefined);
          }
        }
        const socketOf = new Map(sessions.map((s) => [s.id, s.socketPath]));
        const readable = sessions.filter((s) => readers.get(s.socketPath) !== undefined);
        const found = await this.poll(readable, (id, afterSeq) => {
          const reader = readers.get(socketOf.get(id) ?? "");
          if (!reader) return Promise.reject(new Error("no reader"));
          return reader.readOutput(id, afterSeq);
        });
        const next = new Map<string, { incarnation: string; question: CliQuestion }>();
        for (const s of readable) {
          const q = found.get(s.id);
          if (q) next.set(s.id, { incarnation: s.incarnation, question: q });
        }
        this.#latest = next;
      } finally {
        for (const reader of readers.values()) {
          try {
            reader?.close();
          } catch {
            /* ignore */
          }
        }
      }
    };
    this.#inFlight = run()
      .catch(() => {})
      .finally(() => {
        this.#inFlight = undefined;
      });
  }

  /** Resolves when no background poll is running. */
  async idle(): Promise<void> {
    while (this.#inFlight) await this.#inFlight;
  }

  /** Last known questions of these sessions (same incarnation only). */
  latest(
    sessions: ReadonlyArray<Pick<CliQuestionSessionInput, "id" | "incarnation" | "status">>,
  ): Map<string, CliQuestion> {
    const out = new Map<string, CliQuestion>();
    for (const s of sessions) {
      if (s.status !== "running") continue;
      const known = this.#latest.get(s.id);
      if (known && known.incarnation === s.incarnation) out.set(s.id, known.question);
    }
    return out;
  }

  async #pollOne(
    s: CliQuestionSessionInput,
    read: CliQuestionReader,
  ): Promise<CliQuestion | undefined> {
    const cols = Math.max(20, Math.min(400, s.cols ?? 160));
    const rows = Math.max(5, Math.min(200, s.rows ?? 48));
    let watched = this.#sessions.get(s.id);
    if (watched && watched.incarnation !== s.incarnation) {
      watched.term.dispose();
      this.#sessions.delete(s.id);
      watched = undefined;
    }
    if (watched && watched.seq === s.latestSeq) return watched.result;
    if (watched && (watched.term.cols !== cols || watched.term.rows !== rows)) {
      watched.term.resize(cols, rows);
    }
    const floor = Math.max(0, s.latestSeq - this.#maxChunks);
    let fresh = watched === undefined;
    const afterSeq = watched && watched.seq >= floor ? watched.seq : floor;
    if (watched && watched.seq < floor) fresh = true;
    const replay = await this.#boundedRead(read, s.id, Math.min(afterSeq, s.latestSeq));
    this.#stats.reads += 1;
    if (replay.incarnation !== s.incarnation) return undefined;
    let raw = "";
    for (const chunk of replay.chunks) raw += chunk.data;
    this.#stats.chunks += replay.chunks.length;
    this.#stats.bytes += raw.length;
    if (raw.length > this.#maxTailBytes) fresh = true;
    if (fresh) {
      watched?.term.dispose();
      const Ctor = await loadHeadlessTerminal(this.#headlessCtor);
      const term = new Ctor({
        cols,
        rows,
        scrollback: 0,
        allowProposedApi: true,
      }) as unknown as HeadlessTerminal;
      watched = { incarnation: s.incarnation, seq: 0, term, result: undefined };
      this.#sessions.set(s.id, watched);
      raw = boundedTail(raw, this.#maxTailBytes);
    }
    const target = watched!;
    if (raw.length > 0) {
      await new Promise<void>((resolve) => target.term.write(raw, resolve));
    }
    target.seq = replay.latestSeq;
    const buffer = target.term.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < target.term.rows; row += 1) {
      lines.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "");
    }
    target.result = detectCliQuestion(lines.join("\n"), s.profile);
    return target.result;
  }
}
