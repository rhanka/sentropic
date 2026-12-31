import type { ProviderId } from '../providers.js';
import type { ErrorEvent, StreamEvent } from '../streaming.js';

export type SessionProviderId =
  | 'copilot-web' | 'chatgpt-web' | 'gemini-web' | 'claude-web' | 'vibe-web' | (string & {});
export type Presence = 'bound' | 'absent' | 'ambiguous' | 'refused' | 'ended' | 'changed' | 'unsupported';
export type Activity = 'busy' | 'idle' | 'waiting' | 'unknown';
export type Refusal = 'site_off' | 'not_open' | 'signin' | 'limit' | 'site_changed' | 'ambiguous'
  | 'wrong_session' | 'first_question_bound' | 'busy' | 'draft_present' | 'too_long' | 'rule' | 'blocked' | 'stopped';

export interface SessionProviderDescriptor {
  id: SessionProviderId;
  label: string;
  vendor?: ProviderId;
  origins: readonly string[];
  caps: {
    read: boolean;
    send: boolean;
    follow: boolean;
    stop: boolean;
    resume: boolean;
    attach: 'owner';
    model: 'displayed';
  };
}

export interface SessionRecord {
  id: string;
  provider: SessionProviderId;
  address: string;
  nativeId?: string;
  title: string;
  name: string;
  account: string;
  accountKind: 'work' | 'personal';
  presence: Presence;
  activity: Activity;
  partial: boolean;
  addedAt: string;
  lastReadAt?: string;
}

export interface SessionTurn {
  key: string;
  role: 'user' | 'assistant';
  text: string;
  state: 'running' | 'complete' | 'doubtful';
}

export interface SessionPage {
  turns: readonly SessionTurn[];
  cursor: string;
  partial: boolean;
}

export type SendOrigin = { by: 'owner' } | { by: 'comments'; pageId: string }
  | { by: 'rule'; ruleId: string; from: string; hop: 1 | 2 | 3 };

export interface SendRequest {
  inputId: string;
  text: string;
  origin: SendOrigin;
}

export type Delivery = { inputId: string } & (
  | { disposition: 'applied'; turnKey?: string }
  | { disposition: 'refused'; reason: Refusal }
  | { disposition: 'uncertain' }
);

export type SessionEvent = Exclude<StreamEvent, ErrorEvent>
  | { type: 'refused'; data: { reason: Refusal } }
  | { type: 'content_replace'; data: { turnKey: string; text: string } };

export interface SessionProvider {
  readonly descriptor: SessionProviderDescriptor;
  list(): Promise<readonly SessionRecord[]>;
  open(target: { id: string } | { start: SessionProviderId }, signal: AbortSignal): Promise<SessionRecord>;
  read(id: string, before?: string): Promise<SessionPage>;
  send(id: string, request: SendRequest, signal: AbortSignal): Promise<Delivery>;
  follow(id: string, cursor: string, signal: AbortSignal): AsyncIterable<SessionEvent>;
  stop(id: string): Promise<'stopped' | 'nothing_running' | 'uncertain'>;
  resume(id: string, signal: AbortSignal): Promise<SessionPage>;
}

export interface DriveRule {
  id: string;
  ref: string;
  from: string;
  to: string;
  kinds: readonly ('question' | 'review' | 'result' | 'blocker')[];
  mode: 'ask' | 'send';
  returnAnswer: boolean;
  maxPerDay: number;
  until: string;
}

export interface SessionMesh extends Omit<SessionProvider, 'descriptor'> {
  providers(): readonly SessionProviderDescriptor[];
}
