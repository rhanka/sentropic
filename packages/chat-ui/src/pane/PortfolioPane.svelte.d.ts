import type { Component } from 'svelte';
import type { PaneTreeNode } from './tree.js';
import type { ActiveTab, PaneRow, PaneScope } from './types.js';

export type PortfolioPaneLayout = 'rail' | 'drawer' | 'fullscreen';

export type PortfolioPaneProps = {
  /** Chrome: persistent rail, bounded overlay drawer (qualified DS Drawer contained), or full-screen rail. */
  layout: PortfolioPaneLayout;
  /** Drawer visibility (drawer layout only). */
  drawerOpen?: boolean;
  /** Notified when the drawer requests close (Escape, backdrop, close button). The host owns the visibility state. */
  onDrawerClose?: () => void;
  /** Authorized navigation snapshot. */
  nodes: PaneTreeNode[];
  /** Expanded disclosure keys. */
  expanded?: string[];
  /** Selected scope key. */
  selectedKey?: string | null;
  onToggle?: (key: string, expanded: boolean) => void;
  onSelect?: (key: string) => void;
  onOpenConversation?: (key: string) => void;
  /** Inspected scope and its display label. */
  scope: PaneScope;
  scopeLabel: string;
  activeTab: ActiveTab;
  decisions: PaneRow[];
  tracking: PaneRow[];
  /** Pane read model; loading/partial are pane-owned chrome mapped onto the DS ready state. */
  sourceState?: 'ready' | 'loading' | 'partial' | 'unavailable';
  onTabChange?: (tab: ActiveTab) => void;
  onAnswer?: (id: string) => void;
  onOpenDossier?: (id: string) => void;
  onRetry?: () => void;
};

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
declare const PortfolioPane: Component<PortfolioPaneProps>;

export default PortfolioPane;
