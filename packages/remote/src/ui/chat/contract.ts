import type { Draft } from './drafts.ts';
import type { Locale } from '../i18n/text.ts';
import type { Questions, openTerminal } from '../terminal/view.ts';

/** Public instance exported by chat/Conversation.svelte. Release subscriptions in onDestroy. */
export interface ConversationHandle {
  focus(): void;
  read(): void;
  changed(): void;
  readonly questions: Questions;
  readonly none: boolean;
  readonly settled: boolean;
}

/** Default export of chat/Conversation.svelte, rendered once per open session by Shell.svelte.
 * Shell owns the surrounding #conversation section, its visibility and its lifetime.
 * Keep the draft and terminal by reference. Locale changes do not replace the component.
 */
export interface ConversationProps {
  readonly terminal: ReturnType<typeof openTerminal>;
  readonly sid: string;
  readonly fetcher: typeof fetch;
  readonly draft: Draft;
  readonly locale: Locale;
  /** Current catalogue values, without defaults for fields the workstation did not share. */
  metadata?(): { title?: string; model?: string; effort?: string; provider?: string };
  agent(): string;
  waiting(): boolean;
  answer(): void;
  panes(available: boolean, requests: number): void;
  /** Register synchronously on mount, before the terminal starts. */
  ready(handle: ConversationHandle): void;
}

export type ConversationSession = Omit<ConversationProps, 'locale' | 'ready'>;
