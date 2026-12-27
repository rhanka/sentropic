// Labels the pinned design-system comment components compute in English only. The build puts these functions in
// their place (../comment-labels.mjs), so the comments follow the language chosen in the header.
import type { AnchorPayload, CommentState } from '@sentropic/design-system-review-core';
import { formatAnchorLabel } from '@sentropic/design-system-svelte';

type Translate = (fr: string, en: string) => string;
type Count = { count: number; unreadCount?: number; excerpt?: string };

const s = (count: number) => count > 1 ? 's' : '';
const written = ({ count, unreadCount = 0 }: Count) =>
  `${count} commentaire${s(count)}` + (unreadCount > 0 ? `, ${unreadCount} non lu${s(unreadCount)}` : '');
const place = (excerpt?: string) => excerpt?.trim() ? `, sur « ${excerpt.trim()} »` : '';

export const threadStateLabel = (t: Translate, state: CommentState) => state === 'closed' ? t('Fermé', 'Resolved') : t('Ouvert', 'Open');

export function anchorLabel(t: Translate, anchor: AnchorPayload | null, maxLength?: number): string {
  if (anchor === null) return t('Endroit introuvable', 'Unattached');
  // The selector of a block without a name says nothing to a reader.
  if (anchor.t === 'element' && !anchor.aid) return t('Bloc de la page', 'Block of the page');
  const label = formatAnchorLabel(anchor, maxLength);
  return anchor.t === 'region' ? t(label.replace(/^Region/, 'Zone'), label) : label;
}

export function pinLabel(t: Translate, options: Count & { index: number; resolved?: boolean }, english: string): string {
  return t(`Fil ${options.index}, ${written(options)}${options.resolved ? ', fermé' : ''}${place(options.excerpt)}`, english);
}

export const clusterLabel = (t: Translate, threads: number, options: Count, english: string) =>
  t(`${threads} fils regroupés, ${written(options)}${place(options.excerpt)}`, english);
