import type { Component, Snippet } from 'svelte';

export type ChatComposerActionsProps = {
  labels: (key: string) => string;
  stopLabel?: string;
  showStopButton?: boolean;
  stopInFlight?: boolean;
  onStopAssistant?: () => void;
  primaryDisabled?: boolean;
  primaryShowsSteer?: boolean;
  onPrimaryAction?: () => void;
  renderStopIcon?: Snippet;
  renderSteerIcon?: Snippet;
  renderSendIcon?: Snippet;
};

declare const ChatComposerActions: Component<ChatComposerActionsProps>;
export default ChatComposerActions;
