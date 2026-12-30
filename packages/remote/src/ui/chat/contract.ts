import type { Draft } from './drafts.ts';
import type { Locale } from '../i18n/text.ts';
import type { Questions, openTerminal } from '../terminal/view.ts';

/** Local presentation only. The workstation protocol is still under review.
 * The host supplies the settings for this exact share and owns the confirmed selection. */
export interface SettingOption { readonly id: string; readonly label: string }
export interface ModelSettings {
  readonly models: readonly (SettingOption & { provider?: string; levels?: readonly SettingOption[] })[];
  readonly modelId?: string;
  readonly effortId?: string;
  select?(selection: { model: string; effort?: string }): Promise<
    { status: 'applied' | 'next' | 'unknown' } | { status: 'refused'; reason: string }
  >;
}

/** What the workstation says that this session honours from here. Absent means unknown, never no. */
export interface Abilities {
  readonly read?: boolean;
  readonly send?: boolean;
  readonly answer?: boolean;
  /** It is Claude: while its conversation is read, that conversation alone says what it takes. Absent: the list does not name its tool. */
  readonly claude?: boolean;
  /** Its tool takes one plain line and no stop from here: Codex, Vibe, Muse. */
  readonly plain?: boolean;
  /** Its portfolio and its repository, to find it on the workstation. */
  readonly place?: string;
  /** The sign of the session in the list, and its name. */
  readonly state?: string;
  readonly label?: string;
}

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
  metadata?(): { title?: string; model?: string; settings?: ModelSettings };
  agent(): string;
  waiting(): boolean;
  can?(): Abilities;
  panes(available: boolean, requests: number): void;
  /** Register synchronously on mount, before the terminal starts. */
  ready(handle: ConversationHandle): void;
}

export type ConversationSession = Omit<ConversationProps, 'locale' | 'ready'>;
