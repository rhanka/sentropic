import type { ElementRef, ReviewAnchor } from '../../../../core/src/review/anchor.ts';
import type { Box } from './port.ts';

export type DraftAnchor = Pick<ReviewAnchor, 'kind' | 'container' | 'elements' | 'quote'>;

// Kept in the Reader, which lives as long as the open page: a republication
// unmounts the reading view but must not lose an unsent text. `actorId` is
// the signer the text belongs to; another signer never sees or sends it.
export type ParkedDraft = { key: string; anchor: ReviewAnchor; box: Box; choices: ElementRef[]; keys: string[]; label: string; actorId: string };
export type OrphanDraft = { key: string; label: string; actorId: string };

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
  clearAll(): void;
  has(key: string): boolean;
  hasText(): boolean;
  markKept(): void;
  isKept(key: string): boolean;
  resume(key: string): boolean;
}

export function createDraftStore(): DraftStore {
  const drafts = new Map<string, string>();
  const kept = new Set<string>();
  const clear = (key: string) => { drafts.delete(key); kept.delete(key); };
  return {
    body: (key) => drafts.get(key) ?? '',
    save: (key, text) => { if (text) drafts.set(key, text); else clear(key); },
    clear,
    clearAll: () => { drafts.clear(); kept.clear(); },
    has: (key) => drafts.has(key),
    hasText: () => [...drafts.values()].some((text) => text.trim() !== ''),
    markKept: () => { for (const key of drafts.keys()) kept.add(key); },
    isKept: (key) => kept.has(key),
    resume: (key) => kept.delete(key),
  };
}
