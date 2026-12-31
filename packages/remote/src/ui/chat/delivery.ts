import type { MessageKey } from '../i18n/messages.ts';
import { t } from '../i18n/text.ts';
import type { Message } from './model.ts';
import type { FileLabel } from './files.ts';

export type DeliveryStatus = 'pending' | 'applied' | 'refused' | 'kept' | 'uncertain' | 'unconfirmed' | 'oversize' | 'invalid' | 'short';

export interface Delivery {
  readonly id: number;
  readonly content: string;
  readonly after?: string;
  files?: FileLabel[];
  expected?: string;
  status: DeliveryStatus;
  reason?: string;
  notice?: MessageKey;
  unread?: boolean;
  doubt?: boolean;
  checked?: boolean;
  inputId?: string;
  place?: object;
  echo?: string;
}

const attachmentName = '[a-z0-9_-][a-z0-9._-]{0,63}';
const attachmentEnding = new RegExp('(?:^| )\\(attached: (' + attachmentName + '(?: ' + attachmentName + '){0,3}) \\)$');

export function parseAttachmentEcho(text: string) {
  const match = attachmentEnding.exec(text);
  if (!match) return;
  return { text: text.slice(0, match.index), files: match[1].split(' ').map((fileName, index) => ({ id: String(index), fileName })) };
}

/** Place typed sends beside their transcript turns after a reconnect. */
export function reconcileEchoes(deliveries: readonly Delivery[], messages: readonly Message[], place: object) {
  const positions = new Map(messages.map(({ key }, index) => [key, index]));
  const anchor = ({ after }: Delivery) => after === undefined ? -1 : positions.get(after);
  let previous = -1;
  for (const [index, entry] of deliveries.entries()) {
    const matched = positions.get(entry.echo ?? '');
    if (matched !== undefined) previous = Math.max(previous, matched);
    const recovering = entry.status === 'unconfirmed' && entry.expected && entry.after !== undefined;
    if ((!recovering && entry.status !== 'applied') || entry.inputId || entry.echo || !entry.place || entry.place === place) continue;
    const after = anchor(entry);
    if (after === undefined) continue;
    const next = deliveries.slice(index + 1).find(other => positions.has(other.echo ?? ''));
    const end = positions.get(next?.echo ?? '') ?? messages.length;
    const content = (entry.expected ?? entry.content).trim();
    let found = -1;
    for (let at = Math.max(previous, after) + 1; at < end; at++) {
      const message = messages[at];
      if (message.gap) { if (recovering) found = -1; break; }
      const [block] = message.blocks;
      if (message.role !== 'user' || message.inputId || block?.type !== 'text' || block.cut || block.text.trim() !== content) continue;
      if (found !== -1) { found = -1; break; }
      found = at;
      if (!recovering) break;
    }
    if (found !== -1) {
      entry.echo = messages[found].key;
      entry.status = 'applied';
      previous = found;
    }
  }
}

/** Remember confirmed matches only while their turns remain in the transcript window. */
export function retireMissingEchoes(deliveries: Delivery[], messages: readonly Message[]) {
  const keys = new Set(messages.map(({ key }) => key));
  const byInput = new Map(messages.flatMap(({ key, inputId }) => inputId ? [[inputId, key] as const] : []));
  for (let index = deliveries.length - 1; index >= 0; index--) {
    const entry = deliveries[index];
    if (entry.status !== 'applied') continue;
    if (entry.inputId) entry.echo = byInput.get(entry.inputId) ?? entry.echo;
    if (entry.echo && !keys.has(entry.echo)) deliveries.splice(index, 1);
  }
}

export function deliveryWords(doc: Document, { id, status, reason, notice, unread, doubt, checked, files }: Delivery) {
  if (status === 'pending' || status === 'applied') {
    return { id, label: t(doc, status === 'pending' ? 'chat.sending' : 'chat.received'), refused: false };
  }
  const why = reason ? t(doc, `chat.why.${reason}` as MessageKey) : undefined;
  const control = notice ? t(doc, notice) : undefined;
  if (status === 'uncertain' || status === 'unconfirmed') {
    if (checked || files?.length) return { id, label: t(doc, 'chat.delivery.unconfirmed'), refused: false };
    const key = status === 'uncertain' ? 'chat.uncertain' :
      doubt ? unread ? 'chat.unread.unconfirmed' : 'chat.unconfirmed' : 'terminal.send.uncertain';
    return { id, label: t(doc, key), reason: why, notice: control, refused: false };
  }
  const fallback = status === 'kept' ? 'chat.refused' : `chat.${status}` as const;
  const explanation = why ?? (control ? undefined : t(doc, fallback));
  return { id, label: why && files?.length ? why : t(doc, 'chat.notSent'),
    reason: why && files?.length ? undefined : explanation, notice: control, refused: true };
}
