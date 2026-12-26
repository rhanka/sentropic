import type { Component } from 'svelte';
import type { PortfolioPaneProps } from './props.js';

declare const PaneHost: Component<
  { initial: PortfolioPaneProps },
  { update(next: Partial<PortfolioPaneProps>): void }
>;

export default PaneHost;
