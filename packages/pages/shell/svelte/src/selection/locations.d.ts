import type { ReviewAnchor, ElementRef, Point } from '../../../../core/src/review/anchor.ts';
import type { Box, Item } from './port.ts';

export function locate(view: { items: Item[] }, row: { shape: ReviewAnchor } | { anchor: ElementRef }):
  { box: Box; points?: Point[] } | undefined;
