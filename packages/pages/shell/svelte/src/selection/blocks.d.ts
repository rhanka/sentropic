import type { ElementRef } from '../../../../core/src/review/anchor.ts';
import type { Box, Item } from './port.ts';

export function bounds(boxes: Box[]): Box;
export function structuralPath(path: string): string;
export function matcher(saved: ElementRef): (item: ElementRef) => boolean;
export function resolveItem(view: { items: Item[] }, saved: ElementRef): Item | undefined;
