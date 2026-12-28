import type { ReviewAnchor, Point } from '../../../../core/src/review/anchor.ts';
import type { Item } from './port.ts';

export function saveShape(view: { root: Element; items: (Item & { node: Element })[] }, kind: ReviewAnchor['kind'],
  points: Point[], context: ReviewAnchor['context'], image?: string): ReviewAnchor | undefined;
export function project(view: { items: Item[] }, shape: ReviewAnchor): Point[] | undefined;
export function summary(shape: ReviewAnchor, t: (fr: string, en: string) => string): string;
export function toggleElement(shape: ReviewAnchor, item: Item, points: Point[]): ReviewAnchor;
