import type { Cli } from './adapters/contract.js';
import { openPosixControllingTty } from '../consent/tty-posix.js';
import { runConsentPrompt, type ConsentTtyPort } from '../consent/tty-prompt.js';

export const HISTORY_CONSENT = 'masked-history-v3';
export const ANSWER_NOTICE = 'With the Claude plugin, the person in control can answer questions, with an option or in their own words, ' +
  'and allow a tool once or decline it from their phone. No permanent permission is saved.';
export const WORKSTATION_NOTICE = 'For tools other than Claude, permission requests are handled at the workstation.';
export const MASKING_NOTICE = [
  'Recognized passwords, keys and tokens are masked on this workstation before sending.',
  'Unrecognized secrets are sent unchanged.',
  'This can include secrets in free sentences, unfamiliar formats, encoded text or separate messages,',
  'as well as values continued on the next line.',
  'The site can also receive the raw text of the session, including secrets.',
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
      `Share this ${tool} conversation only.\n${CONVERSATION_TERMS_TEXT.replace(ANSWER_NOTICE, WORKSTATION_NOTICE)}`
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
  /** Why its conversation is not shared with it. */
  readonly reason?: string;
}
export interface ShareListPrompt {
  readonly rows: readonly ShareListRow[];
  readonly alreadyShared: number;
  readonly leftOut: readonly string[];
}

const sessions = (count: number) => `${count} session${count === 1 ? '' : 's'}`;

export function shareListStatement({ rows, alreadyShared, leftOut }: ShareListPrompt): string {
  const readable = rows.filter(row => row.kind === 'conversation');
  const conversations = readable.length;
  const notices = [
    ...(readable.some(row => row.tool === 'claude') ? [ANSWER_NOTICE] : []),
    ...(readable.some(row => row.tool !== 'claude') ? [WORKSTATION_NOTICE] : [])
  ].join('\n');
  const counts = [
    ...(conversations ? [`${conversations} marked conversation`] : []),
    ...(rows.length > conversations ? [`${rows.length - conversations} marked no conversation`] : [])
  ].join(', ');
  return [
    `Share ${rows.length === 1 ? 'this session' : `these ${sessions(rows.length)}`} with the site: ${counts}.`,
    'They come from every folder. Sessions opened later are not shared.',
    'For every session listed, the person in control can type in it, and the site can receive its raw text, secrets included.',
    ...(conversations ? ['For each session marked conversation, also:', CONVERSATION_TERMS_TEXT.replace(ANSWER_NOTICE, notices)] : []),
    '',
    ...rows.flatMap((row, index) => [
      `${String(index + 1).padStart(3)}. ${row.kind === 'conversation' ? row.kind : 'no conversation'}  ${row.tool}  ${row.label}${
        row.reason ? `: ${row.reason}` : ''}`, `     ${row.detail}`]),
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
