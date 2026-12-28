import type { ReviewAnchor, ElementRef } from '../../../../core/src/review/anchor.ts';
import { summary } from './shapes.js';

type Translate = (fr: string, en: string) => string;
export const limitedLabel = (t: Translate) => t(
  'Vue limitée pour ce document. Repères indisponibles.',
  'Limited view for this document. Anchors unavailable.');

export function roleLabel(role: string, t: Translate) {
  const labels: Record<string,string> = {
    cell:t('Cellule','Cell'), columnheader:t('En-tête','Header'), rowheader:t('En-tête','Header'),
    table:t('Tableau','Table'), row:t('Ligne','Row'), column:t('Colonne','Column'),
    paragraph:t('Paragraphe','Paragraph'), heading:t('Titre','Heading'), listitem:t('Élément','Item'),
    list:t('Liste','List'), figure:t('Figure','Figure'), section:t('Section','Section'), card:t('Carte','Card'), button:t('Bouton','Button'),
  };
  return labels[role] ?? t('Bloc','Block');
}

export function describeItem(item: ElementRef, t: Translate) {
  const context = item.role !== 'column' && item.table ?
    [item.table.columnHeader,item.table.rowHeader].filter(Boolean).join(' / ') : '';
  return [roleLabel(item.role,t),context || item.text.slice(0,86)].filter(Boolean).join(' · ');
}

export function hoverLabel(item: ElementRef, t: Translate) {
  if (item.role === 'table') return roleLabel(item.role,t);
  if (!['row','column','section','card'].includes(item.role)) return describeItem(item,t);
  const name = Array.from(item.role === 'column' ? item.table?.columnHeader ?? '' : item.text)
    .slice(0,40).join('');
  return [roleLabel(item.role,t),name].filter(Boolean).join(' · ');
}

export function describe(anchor: ReviewAnchor, t: Translate) {
  if (anchor.kind === 'block') return describeItem(anchor.elements[0],t);
  if (anchor.kind === 'text') return '“' + anchor.quote + '”';
  return (anchor.kind === 'rect' ? t('Rectangle','Rectangle') : t('Cerclage','Lasso')) + ' · ' + summary(anchor,t);
}
