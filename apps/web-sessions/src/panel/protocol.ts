import type { ConversationApproval, SessionName } from '../worker/sessions.js';

export const panelMessage = 'web-sessions:panel';
export const followPort = 'web-sessions:follow';

export type PanelAction =
  | { action: 'ping' | 'list' | 'stop-all' }
  | { action: 'teach' | 'identify'; tabId: number }
  | { action: 'recipe'; source: string; pattern: string }
  | { action: 'add'; approval: ConversationApproval; fields: SessionName }
  | { action: 'cached' | 'read' | 'resume' | 'stop' | 'unconfirmed'; id: string }
  | { action: 'send'; id: string; inputId: string; text: string }
  | { action: 'send-comments'; id: string; inputId: string; text: string; pageId: string }
  | { action: 'resolve-send'; id: string; inputId: string; sent: boolean };

export type PanelReply<T> = { ok: true; value: T } | { ok: false; reason: string };
export type FollowRequest = { id: string; cursor: string };
