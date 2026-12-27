import type { ElementRef } from '../../../../core/src/review/anchor.ts';
import type { Box, Item } from './port.ts';

export function snapshot(root: Element): { items: unknown[]; limited?: boolean };
export function bounds(boxes: Box[]): Box;
export function resolveItem(view: { items: Item[] }, saved: ElementRef): Item | undefined;
