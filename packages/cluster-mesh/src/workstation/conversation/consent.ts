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
