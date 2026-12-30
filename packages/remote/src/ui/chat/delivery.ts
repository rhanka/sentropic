import type { MessageKey } from '../i18n/messages.ts';
import { t } from '../i18n/text.ts';

export type DeliveryStatus = 'pending' | 'applied' | 'refused' | 'kept' | 'uncertain' | 'unconfirmed' | 'oversize' | 'invalid' | 'short';

export interface Delivery {
  readonly id: number;
  readonly content: string;
  readonly after?: string;
  status: DeliveryStatus;
  reason?: string;
  notice?: MessageKey;
  unread?: boolean;
  doubt?: boolean;
  inputId?: string;
  place?: object;
  echo?: string;
}

export function deliveryWords(doc: Document, { id, status, reason, notice, unread, doubt }: Delivery) {
  if (status === 'pending' || status === 'applied') {
    return { id, label: t(doc, status === 'pending' ? 'chat.sending' : 'chat.received'), refused: false };
  }
  const why = reason ? t(doc, `chat.why.${reason}` as MessageKey) : undefined;
  const control = notice ? t(doc, notice) : undefined;
  if (status === 'uncertain' || status === 'unconfirmed') {
    const key = status === 'uncertain' ? 'chat.uncertain' :
      doubt ? unread ? 'chat.unread.unconfirmed' : 'chat.unconfirmed' : 'terminal.send.uncertain';
    return { id, label: t(doc, key), reason: why, notice: control, refused: false };
  }
  const fallback = status === 'kept' ? 'chat.refused' : `chat.${status}` as const;
  const explanation = why ?? (control ? undefined : t(doc, fallback));
  return { id, label: t(doc, 'chat.notSent'), reason: explanation, notice: control, refused: true };
}
