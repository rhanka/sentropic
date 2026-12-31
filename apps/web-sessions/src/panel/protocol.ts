import type { ConversationApproval, RelinkApproval, SessionName } from '../worker/sessions.js';
import type { RuleDraft } from '../../../../packages/llm-mesh/src/sessions/rules.js';

export const panelMessage = 'web-sessions:panel';
export const followPort = 'web-sessions:follow';

export type PanelAction =
  | { action: 'ping' | 'list' | 'stop-all' }
  | { action: 'teach' | 'identify'; tabId: number }
  | { action: 'recipe'; source: string; pattern: string }
  | { action: 'add'; approval: ConversationApproval; fields: SessionName }
  | { action: 'cached' | 'read' | 'resume' | 'stop' | 'unconfirmed' | 'binding-lost' | 'remove'; id: string }
  | { action: 'preview-relink'; id: string; tabId: number }
  | { action: 'rebind'; id: string; approval: RelinkApproval }
  | { action: 'send'; id: string; inputId: string; text: string }
  | { action: 'send-comments'; id: string; inputId: string; text: string; pageId: string }
  | { action: 'rules-list' | 'rules-resume' }
  | { action: 'rule-add'; draft: RuleDraft }
  | { action: 'rule-remove' | 'rule-approve'; id: string }
  | { action: 'rule-mode'; id: string; mode: 'ask' | 'send' }
  | { action: 'resolve-send'; id: string; inputId: string; sent: boolean };

export type PanelReply<T> = { ok: true; value: T } | { ok: false; reason: string };
export type FollowRequest = { id: string; cursor: string };
