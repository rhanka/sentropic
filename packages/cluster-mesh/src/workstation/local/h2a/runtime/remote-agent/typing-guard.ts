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
