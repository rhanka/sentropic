import type { ResolverOutcome } from '../anchors.js';

export const EXCHANGE_FORMAT = 'comments-exchange/1';
export const EXCHANGE_LIMITS = Object.freeze({
  bytes: 2 * 1024 * 1024, threads: 2000, messages: 5000, textBytes: 8192, rev: 1_000_000,
});
export type ExchangeLimits = typeof EXCHANGE_LIMITS;
export type ExchangeErrorCode =
  | 'too-large' | 'too-many' | 'not-comments' | 'unknown-version' | 'not-allowed' | 'invalid'
  | 'unknown-field' | 'duplicate' | 'no-document' | 'no-version' | 'other-document' | 'no-right';

export class ExchangeError extends Error {
  constructor(
    readonly code: ExchangeErrorCode,
    readonly path?: string,
    readonly line?: number,
  ) {
    super([code, line === undefined ? undefined : 'Line ' + line, path].filter(Boolean).join(' — '));
    this.name = 'ExchangeError';
  }
}

export interface ExchangeDocument { id: string; version?: string; title: string }
export interface ExchangeFile {
  format: typeof EXCHANGE_FORMAT;
  output: 'full' | 'shareable';
  removed?: number;
  document: ExchangeDocument;
  threads?: ExchangeThread[];
}
export type ExchangePlace = { kind: 'document' } | {
  kind: 'block' | 'text';
  block?: string; also?: string[]; row?: string; column?: string; quote?: string; label: string;
};
export interface ExchangeThread {
  id: string; created: string; version?: string;
  state: 'open' | 'closed'; rev: number; place: ExchangePlace;
  messages?: (ExchangeMessage | ExchangeDeletion)[];
}
export interface ExchangeChoice { id: string; words: string }
export interface ExchangeMessage {
  id: string; name: string; key: string; created: string; rev: number;
  edited?: string; agent?: true; choice?: ExchangeChoice[]; text?: string;
}
export interface ExchangeDeletion { id: string; deleted: true }
export type Mark = 'open' | 'internal' | null;
export interface QuestionOption { id: string; label: string; consequence?: string }
export interface DocumentQuestion {
  id: string; passage?: string; label: string; text: string; detail?: string;
  options?: QuestionOption[]; several?: true; recommended?: string;
}
export interface DocumentView {
  id: string; version: string | null; title: string; mark: Mark;
  passage(anchor: string, row?: string, column?: string): Passage | null;
}
export interface Passage {
  part: 'body' | 'origin' | 'reason' | 'question'; mark: Mark; words: string; label: string;
  options?: QuestionOption[]; several?: true; missing?: 'row' | 'column'; removed?: true;
}
export interface LocatedPlace {
  outcome: ResolverOutcome; missing?: 'words' | 'row' | 'column' | 'block'; removed?: true;
}
export interface ImportPlan {
  file: ExchangeFile; otherDocument: boolean; same: number; added: string[]; changed: string[];
  deleted: string[]; own: string[]; lost: string[];
  states: { id: string; from: ExchangeThread['state']; to: ExchangeThread['state'] }[];
  metadata: { id: string; from: Pick<ExchangeThread, 'place' | 'version'>; to: Pick<ExchangeThread, 'place' | 'version'> }[];
  different: { id: string; kind: 'message' | 'thread' | 'author'; kept: string; other: string }[];
}
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  onChange?(listener: (key: string | null) => void): () => void;
}
