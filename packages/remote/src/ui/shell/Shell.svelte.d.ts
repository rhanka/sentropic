import type { Component } from 'svelte';
import type { ConversationHandle, ConversationSession } from '../chat/contract.ts';
import type { Locale } from '../i18n/text.ts';

import type { SharedHeaderProps, HeaderControls } from '../../../../site-header/src/SharedHeader.svelte.js';

import type { PaneItem, PortfolioPaneProps } from '@sentropic/chat-ui/pane';

export type Shortcut = 'portfolios' | 'activity' | 'search';
export interface Navigation {
  rail: boolean;
  drawer: boolean;
  waiting?: string;
  portfolios: string;
  activity: string;
  search: string;
  show(target: Shortcut): void;
  close(): void;
}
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
export interface ShellControls {
  navigate(next: Navigation): void;
  returnToRail(target: Shortcut): void;
  setPane(props?: PortfolioPaneProps, visible?: PaneItem[]): void;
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
