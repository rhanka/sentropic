import type { Component } from 'svelte';
import type { ConversationHandle, ConversationSession } from '../chat/contract.ts';
import type { Locale } from '../i18n/text.ts';

import type { SharedHeaderProps, HeaderControls } from '../../../../site-header/src/SharedHeader.svelte.js';

import type { PortfolioPaneProps } from '@sentropic/chat-ui/pane';

interface ShellRegions {
  body: HTMLElement;
  list: HTMLElement;
  nodes: HTMLDivElement;
  container: HTMLDivElement;
  chrome: HTMLDivElement;
  workspace: HTMLDivElement;
  mainPanel: HTMLElement;
  conversation: HTMLElement;
}
interface ShellControls {
  setPane(props?: PortfolioPaneProps): void;
  focusSection(target: 'portfolios' | 'activity' | 'search'): Promise<void> | undefined;
  header(): HeaderControls | undefined;
  setHeader(props: SharedHeaderProps): void;
  regions(): ShellRegions;
  openConversation(session: ConversationSession): ConversationHandle;
  closeConversation(): void;
  localize(locale: Locale): void;
}
declare const Shell: Component<{ initialLocale: Locale }, ShellControls>;
export default Shell;
