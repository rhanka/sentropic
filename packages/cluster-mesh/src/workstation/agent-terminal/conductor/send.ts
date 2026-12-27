// SPDX-License-Identifier: Apache-2.0
import { Refusal } from '../hands/folder.js';
import { defineHand, result } from '../hands/hand.js';
import { checkText, dispatch } from '../messages/dispatch.js';
import type { Messages } from '../messages/index.js';
import type { PlainScreen } from '../terminal/screen.js';
import { TEXTS } from '../terminal/texts.js';
import { visibleLine } from '../terminal/visible.js';
import type { Hand, Session } from '../types.js';
import type { ReplyBudget } from './budget.js';

export interface SendOptions {
  readonly messages: Pick<Messages, 'send'>;
  readonly screen: Pick<PlainScreen, 'line'>;
  readonly mask: (text: string) => string;
  /** The one of the present conversation. */
  readonly budget: () => ReplyBudget;
  /** Reads the seat: why this session does not hold it, or null. */
  readonly seat: () => Promise<string | null>;
  readonly session: () => Session;
  readonly recipient: (to: string) => boolean;
  readonly reserved: (to: string) => () => void;
}

/** The only effect of a conductor. Nobody is asked, so the budget decides, and the owner sees what leaves. */
export function createSendHand({ messages, screen, mask, budget, seat, session, recipient, reserved }: SendOptions): Hand {
  const check = (to: string): void => {
    const refusal = budget().refusal(to, Date.now());
    if (refusal) throw new Refusal(refusal);
  };
  return defineHand({
    name: 'send_message', verb: 'send', asks: 'nothing', resultBytes: 2048,
    description: 'Send one short text to another session: the sender of a message that you received, or your coordinator.',
    properties: { to: { type: 'string', description: 'Exact address, as in the message' }, text: { type: 'string' } }, required: ['to', 'text'],
    preview(args) {
      const to = args.to as string, text = args.text as string;
      checkText(text);
      check(to);
      return { target: visibleLine(to) };
    },
    async run(args) {
      const to = args.to as string, text = mask(args.text as string);
      const why = await seat();
      if (why !== null) throw new Refusal(TEXTS.notSent(why));
      check(to);
      if (!recipient(to)) throw new Refusal('Reply only to a current sender or the configured coordinator.');
      checkText(args.text as string);
      const id = await dispatch(session(), messages, to, text, () => {
        const refund = budget().sent(to, Date.now()), restore = reserved(to);
        screen.line('notice', TEXTS.sending(visibleLine(to)));
        screen.line('message', text);
        return () => { refund(); restore(); };
      });
      const receipt = TEXTS.sent(visibleLine(to), visibleLine(id));
      screen.line('notice', receipt);
      return result('ok', receipt);
    },
  });
}
