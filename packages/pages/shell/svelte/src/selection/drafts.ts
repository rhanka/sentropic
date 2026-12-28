import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';

export type DraftAnchor = Pick<ReviewAnchor, 'kind' | 'container' | 'elements' | 'quote'>;

export function threadDraftKey(pageId: string, actorId: string, threadId: string): string {
  return JSON.stringify(['thread', pageId, actorId, threadId]);
}

export function pageDraftKey(pageId: string, actorId: string): string {
  return JSON.stringify(['page', pageId, actorId]);
}

export function placeDraftKey(pageId: string, actorId: string, anchor: DraftAnchor): string {
  return JSON.stringify([
    'place', pageId, actorId, anchor.kind, anchor.container.path,
    anchor.elements.map((element) => [element.role, element.path, element.excluded ? 1 : 0]),
    anchor.kind === 'text' ? (anchor.quote ?? '') : anchor.kind === 'block' ? null : anchor.container.points,
  ]);
}

export interface DraftStore {
  body(key: string): string;
  save(key: string, text: string): void;
  clear(key: string): void;
  has(key: string): boolean;
}

export function createDraftStore(): DraftStore {
  const drafts = new Map<string, string>();
  return {
    body: (key) => drafts.get(key) ?? '',
    save: (key, text) => { if (text) drafts.set(key, text); else drafts.delete(key); },
    clear: (key) => { drafts.delete(key); },
    has: (key) => drafts.has(key),
  };
}
