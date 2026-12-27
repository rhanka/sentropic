import type { Component } from 'svelte';
import type { ConversationHandle, ConversationSession } from '../chat/contract.ts';
import type { Locale } from '../i18n/text.ts';

interface ShellRegions {
  container: HTMLDivElement;
  chrome: HTMLDivElement;
  workspace: HTMLDivElement;
  mainPanel: HTMLElement;
  conversation: HTMLElement;
}
interface ShellControls {
  regions(): ShellRegions;
  openConversation(session: ConversationSession): ConversationHandle;
  closeConversation(): void;
  localize(locale: Locale): void;
}
declare const Shell: Component<{ initialLocale: Locale }, ShellControls>;
export default Shell;
