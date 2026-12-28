import type { Component } from 'svelte';
import type { PortfolioPaneProps } from './props.js';

export type { PortfolioPaneLayout, PortfolioPaneProps } from './props.js';

/**
 * PortfolioPane — NavShell/PanelStack assembly. Tree above, activity footer
 * keeps 30% of pane height by default (owner 01/12, stylesheet-driven) and
 * scrolls apart from the tree. A separator between the zones resizes the
 * activity share by pointer and keyboard (role="separator", 20-50 band) and
 * the proportion is remembered per user in localStorage with a safe fallback
 * to 30. The value travels as the `--pane-split` custom property on the pane
 * root only; tree, activity and separator carry no inline style.
 * Fullscreen maps to the rail chrome; the host places it beside
 * the conversation. The closed-drawer trigger is lot-14 host scope.
 *
 * Host precondition: the pane root needs a definite height. `.pane` is
 * `height: 100%` with `container-type: size`, so the activity share
 * (`clamp(20, var(--pane-split, 30), 50)` container-height percentages)
 * resolves against the host-provided height; without a definite host height
 * the split and the independent scroll regions do not hold.
 */
declare const PortfolioPane: Component<PortfolioPaneProps, {
  focusSection(target: 'portfolios' | 'activity' | 'search'): Promise<void>;
}, 'openSections'>;

export default PortfolioPane;
