import type { ImportAcceptance } from './import.js';
import type {
  DocumentView, ExchangeDocument, ExchangeFile, ExchangeMessage, ExchangePlace, ExchangeThread, ImportPlan, StorageLike,
} from './types.js';

export interface LocalCommentsOptions {
  storage: StorageLike | null;
  document: ExchangeDocument;
  initial?: string;
  now?: () => Date;
  random?: (bytes: Uint8Array) => void;
}
export interface LocalComments {
  list(): ExchangeThread[];
  others(): ExchangeFile[];
  subscribe(listener: () => void): () => void;
  person(): { name: string | null; key: string };
  setName(name: string): void;
  create(place: ExchangePlace, text: string): ExchangeThread;
  reply(threadId: string, text: string): ExchangeMessage;
  edit(messageId: string, text: string): ExchangeMessage;
  remove(messageId: string): void;
  answer(questionId: string, optionIds: string[], text: string, view: DocumentView): ExchangeMessage;
  setState(threadId: string, state: 'open' | 'closed'): void;
  copied(): void;
  erase(): void;
  damagedFiles(): string[];
  output(kind: 'full' | 'shareable', view: DocumentView | null, documentId?: string): ExchangeFile;
  status(): { persisted: boolean; uncopied: number; damaged: number };
  plan(input: string | Uint8Array, view: DocumentView | null): ImportPlan;
  apply(plan: ImportPlan, accept: ImportAcceptance): void;
}
