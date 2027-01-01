import type { Component } from 'svelte';

export type SpeechControlProps = {
  /** Under an answer, beside the field, or above it while something is read. */
  kind: 'read' | 'hands-free' | 'stop';
  label: string;
  on: boolean;
  onclick: () => void;
};

declare const SpeechControl: Component<SpeechControlProps>;

export default SpeechControl;
