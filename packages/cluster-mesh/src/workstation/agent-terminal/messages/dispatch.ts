// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { Refusal } from '../hands/folder.js';
import { TEXTS } from '../terminal/texts.js';
import { visibleLine } from '../terminal/visible.js';
import type { MessageClient, Session } from '../types.js';
import { NotWritten } from './bridge.js';

export function checkText(text: string) {
  if (!text.trim() || Buffer.byteLength(text) > 8192) throw new Refusal('the text must hold 1 to 8192 bytes');
}

export const uncertain = (to: string) => `Delivery to ${visibleLine(to)} is uncertain. Check with the recipient before retrying.`;

/** Only the returned envelope ID confirms dispatch. A crash leaves the intent unresolved. */
export async function dispatch(session: Session, messages: Pick<MessageClient, 'send'>, to: string, text: string,
  reserved?: () => () => void): Promise<string> {
  checkText(text);
  if (session.mail().uncertain.some(prior => prior.to === to && prior.text === text))
    throw new Refusal(uncertain(to));
  const attempt = randomUUID();
  await session.append({ type: 'send-intent', attempt, to, text });
  const release = reserved?.();
  try {
    const envelopeId = await messages.send(to, text);
    if (!envelopeId?.trim()) throw new Error('Missing envelope ID');
    await session.append({ type: 'sent', attempt, envelopeId });
    return envelopeId;
  } catch (error) {
    if (error instanceof NotWritten) {
      await session.append({ type: 'send-cancelled', attempt });
      release?.();
      throw new Refusal(TEXTS.notSent(visibleLine(error.message)));
    }
    throw new Refusal(`${uncertain(to)} ${visibleLine(error instanceof Error ? error.message : String(error))}`);
  }
}
