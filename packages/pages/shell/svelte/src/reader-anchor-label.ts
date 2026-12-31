import { get } from 'svelte/store';
import type { AnchorPayload } from '@sentropic/design-system-review-core';
import { formatAnchorLabel, REVIEW_LABELS_FR } from '@sentropic/design-system-svelte';
import { locale, translate } from './locale.ts';

// Never expose a selector or an author's arbitrary anchor ID to readers.
export function readerAnchorLabel(anchor: AnchorPayload | null): string {
  const t = get(translate);
  if (!anchor) return t('Endroit introuvable', 'Unattached');
  if (anchor.t === 'element') {
    if (anchor.aid === 'heading') return t('Titre de la page', 'Page heading');
    return t('Bloc sélectionné', 'Selected block');
  }
  if (anchor.t === 'text' && anchor.q.exact.trim()) return formatAnchorLabel(anchor, 140);
  return formatAnchorLabel(anchor, get(locale) === 'fr' ? { labels: REVIEW_LABELS_FR } : {});
}
