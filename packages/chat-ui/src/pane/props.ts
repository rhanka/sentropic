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
