import type { Component } from 'svelte';
import type { PaneTreeNode } from './tree.js';
import type { ActiveTab, PaneRow, PaneScope } from './types.js';

export type PortfolioPaneLayout = 'rail' | 'drawer' | 'fullscreen';

export type PortfolioPaneProps = {
  /** Chrome: persistent rail, overlay drawer, or full-screen rail. */
  layout: PortfolioPaneLayout;
  /** Drawer visibility (drawer layout only). */
  drawerOpen?: boolean;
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
  sourceState?: 'ready' | 'unavailable';
  onTabChange?: (tab: ActiveTab) => void;
  onAnswer?: (id: string) => void;
  onOpenDossier?: (id: string) => void;
};

/**
 * PortfolioPane — NavShell/PanelStack assembly. Tree above, activity footer
 * keeps 50% of pane height (owner 30/11) and scrolls apart from the tree.
 */
declare const PortfolioPane: Component<PortfolioPaneProps>;

export default PortfolioPane;
