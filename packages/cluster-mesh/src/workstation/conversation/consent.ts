import { openPosixControllingTty } from '../consent/tty-posix.js';
import { runConsentPrompt, type ConsentTtyPort } from '../consent/tty-prompt.js';

export const HISTORY_CONSENT = 'unmasked-history-v1';
export const CONVERSATION_TERMS_TEXT = [
  'Share the conversation of this session with the site:',
  '  - the exchanges already written in this session, and the next ones;',
  '  - your messages, the answers, and the tool calls with their results;',
  '  - as they are, like in the terminal: passwords and keys are not hidden.',
  'Internal reasoning, hook context, sub-agents and images are not sent.',
  'Stop sharing at any time from this workstation.'
].join('\n');

export type ConversationAnswer = 'accepted' | 'refused' | 'no-terminal';

/** One question, on the local terminal only. Nothing else can answer it. */
export async function askConversationConsent(
  session: string,
  openTty: () => ConsentTtyPort = openPosixControllingTty
): Promise<ConversationAnswer> {
  let tty: ConsentTtyPort;
  try {
    tty = openTty();
  } catch {
    return 'no-terminal';
  }
  const outcome = await runConsentPrompt(tty, {
    sessionLabel: session, source: 'human-rc-line', statement: CONVERSATION_TERMS_TEXT
  });
  return outcome.approved ? 'accepted' : 'refused';
}
