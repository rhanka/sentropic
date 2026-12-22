// What the owner said, and nothing else. The CLIs send through the same event
// what the owner typed and what a machine produced: notifications, wake-ups,
// scheduled prompts, messages of other sessions, reports of sub-agents. No CLI
// marks the origin in the event, so the known forms are recognised here. When a
// text can be read both ways it is dropped: a missing line is better than a
// machine's words recorded as the owner's.
import { createHash } from 'node:crypto';
import { scannedPart } from './screen.js';

/** Characters without a shape, which could hide the first character of a tag. */
const EDGE = /^[\s\p{Cf}]+/u;
const trimmed = (text: string): string => text.replace(EDGE, '').trimEnd();

/** Compares a scheduled prompt with the one that arrives, whatever the line ends. */
export const promptDigest = (prompt: string): string =>
  createHash('sha256').update(trimmed(prompt.replace(/\r\n?/g, '\n')), 'utf8').digest('hex');

/** A passage the owner pasted. Claude Code marks it with a tag, but the owner chose to send it. */
const PASTED = /^<pasted_content\b/;
const AUTOMATIC: readonly RegExp[] = [
  // Every harness names its tags with a hyphen or an underscore: task-notification,
  // cross-session-message, system-reminder, command-name, session_message, environment_context.
  /^<\/?[a-z][a-z0-9]*[-_][a-z0-9_-]*(?=[\s/>])/i,
  /^<(?:channel|heartbeat|tick|event|wakeup|notification)(?=[\s/>])/i,
  /^<<[a-z][a-z-]*>>/i, // <<autonomous-loop>>
  // Frames in capitals: SYSTEM NOTIFICATION, SCHEDULED TASK, MESSAGE FROM NON-USER SOURCE, TALK FROM A VOICE CALL.
  /^\[[A-Z][A-Z -]*(?:NOT USER INPUT|AUTOMATED|NON-USER)[^\]]*\]/,
  /^\[Request interrupted/,
  /^\[Your previous response had no visible output/,
  /^\[Cross-session delivery notice\]/,
  /^\[\d+ prior \/loop wakeups?/,
  /^\[h2a(?:-wake)?[\s\]]/,
  /^(?:Another Claude session|A peer session|The coordinator|A teammate) sent a message/,
  /^This is from another Claude session/,
  /^Activity was observed in the bound conversation/,
  /^This session is being continued from a previous conversation/,
  /^Stop hook feedback:/,
];
/** Blocks a harness adds on a new line after the words of the owner. One that is cut, even inside its tag, goes to the end of the text. */
const ADDED = /(?<=\n[^\S\n]{0,8})<(system-reminder|task-notification|cross-session-message|agent-message)(?=[\s>])[\s\S]*?(?:<\/\1>|$)/g;

/** The words of the owner in a submitted prompt, or undefined when a machine produced it. Only the part that can be recorded is read. */
export const ownerTextOf = (prompt: string, isScheduled: (digest: string) => boolean): string | undefined => {
  const text = trimmed(prompt);
  if (text.length === 0 || isScheduled(promptDigest(text))) return undefined;
  if (!PASTED.test(text) && AUTOMATIC.some((form) => form.test(text))) return undefined;
  const words = trimmed(scannedPart(text).replace(ADDED, ''));
  return words.length === 0 ? undefined : words;
};
