import type { Cli } from './adapters/contract.js';
import { openPosixControllingTty } from '../consent/tty-posix.js';
import { runConsentPrompt, type ConsentTtyPort } from '../consent/tty-prompt.js';

export const HISTORY_CONSENT = 'masked-history-v3';
export const ANSWER_NOTICE = 'With the Claude plugin, the person in control can answer a single-choice question ' +
  'or allow a tool once or decline it from their phone. No permanent permission is saved.';
export const MASKING_NOTICE = [
  'Recognized passwords, keys and tokens are masked on this workstation before sending.',
  'Unrecognized secrets are sent unchanged.',
  'This can include secrets in free sentences, unfamiliar formats, encoded text or separate messages,',
  'as well as values continued on the next line.',
  'The terminal view shows the raw terminal, including secrets.',
].join(' ');
export const CONVERSATION_TERMS_TEXT = [
  'Share the exchanges already written in this session, and the next ones, with the site.',
  'This includes your messages, replies, tool calls and results, permission requests and the session title.',
  ANSWER_NOTICE,
  MASKING_NOTICE,
  'Internal reasoning, hook context, sub-agents and images are not sent.',
  'Stop sharing at any time from this workstation.'
].join('\n');

export type ConversationAnswer = 'accepted' | 'refused' | 'no-terminal';

/** One question, on the local terminal only. Nothing else can answer it. */
export async function askConversationConsent(
  session: string,
  openTty: () => ConsentTtyPort = openPosixControllingTty,
  tool: Cli = 'claude'
): Promise<ConversationAnswer> {
  let tty: ConsentTtyPort;
  try {
    tty = openTty();
  } catch {
    return 'no-terminal';
  }
  const outcome = await runConsentPrompt(tty, {
    sessionLabel: session, source: 'human-rc-line',
    statement: tool === 'claude' ? CONVERSATION_TERMS_TEXT :
      `Share this ${tool} conversation only.\n${CONVERSATION_TERMS_TEXT.replace(ANSWER_NOTICE, 'Permission requests must be handled in the terminal.')}`
  });
  return outcome.approved ? 'accepted' : 'refused';
}

export const SHARE_LIST_TIMEOUT_MS = 300_000;

/** One listed session. Every text is already safe to print on one line. */
export interface ShareListRow {
  readonly kind: 'conversation' | 'terminal';
  readonly tool: string;
  readonly label: string;
  readonly detail: string;
}
export interface ShareListPrompt {
  readonly rows: readonly ShareListRow[];
  readonly alreadyShared: number;
  readonly leftOut: readonly string[];
}

const sessions = (count: number) => `${count} session${count === 1 ? '' : 's'}`;

export function shareListStatement({ rows, alreadyShared, leftOut }: ShareListPrompt): string {
  const conversations = rows.filter(row => row.kind === 'conversation').length;
  const counts = [
    ...(conversations ? [`${conversations} marked conversation`] : []),
    ...(rows.length > conversations ? [`${rows.length - conversations} marked terminal`] : [])
  ].join(', ');
  return [
    `Share ${rows.length === 1 ? 'this session' : `these ${sessions(rows.length)}`} with the site: ${counts}.`,
    'They come from every folder. Sessions opened later are not shared.',
    'For every session listed, the person in control can watch the terminal, secrets included, and type in it.',
    ...(conversations ? ['For each session marked conversation, also:', CONVERSATION_TERMS_TEXT] : []),
    '',
    ...rows.flatMap((row, index) => [
      `${String(index + 1).padStart(3)}. ${row.kind}  ${row.tool}  ${row.label}`, `     ${row.detail}`]),
    '',
    ...(alreadyShared ? [`Already shared, unchanged: ${alreadyShared}`] : []),
    ...(leftOut.length ? [`Left out: ${leftOut.join(', ')}`] : []),
    'To leave one out: press Enter, run "h2a remote off <n-...>", then run this command again.',
    'To stop them all later: h2a remote off --all',
    'This question closes in 5 minutes.'
  ].join('\n');
}

/** One question for the whole list, on the local terminal only. */
export async function askShareListConsent(
  prompt: ShareListPrompt,
  openTty: () => ConsentTtyPort = openPosixControllingTty
): Promise<ConversationAnswer> {
  let tty: ConsentTtyPort;
  try {
    tty = openTty();
  } catch {
    return 'no-terminal';
  }
  const outcome = await runConsentPrompt(tty, {
    sessionLabel: `${sessions(prompt.rows.length)} of this workstation`, source: 'human-rc-line',
    statement: shareListStatement(prompt), timeoutMs: SHARE_LIST_TIMEOUT_MS
  });
  return outcome.approved ? 'accepted' : 'refused';
}
