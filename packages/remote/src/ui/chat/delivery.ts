import type { MessageKey } from '../i18n/messages.ts';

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
