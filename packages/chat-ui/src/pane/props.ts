import type { PaneAgentStatus, PaneSignal, PaneTreeNode } from './tree.js';
import type { ActiveTab, PaneRow, PaneScope } from './types.js';

export type PortfolioPaneLayout = 'rail' | 'drawer' | 'fullscreen';

/** A host may know only a shared session. No portfolio or tenant identifier is needed to display it. */
export type PaneItem = Omit<PaneTreeNode, 'scope' | 'kind' | 'children'> & {
  kind: PaneTreeNode['kind'] | 'shared';
  scope?: PaneScope;
  children: PaneItem[];
  canOpen?: boolean;
  /** The host can draw its own measured state inside the selection button. */
  renderSession?: (button: HTMLButtonElement) => void;
};

export type PaneWords = {
  title: string; navigation: string; resize: string;
  expand: string; collapse: string; open: string;
  decisions: string; tracking: string; activityTabs?: string;
  decisionsUnavailable: string; trackingUnavailable: string;
  signLabels?: Partial<Record<NonNullable<PaneSignal> | PaneAgentStatus, string>>;
};

export type PortfolioPaneProps = {
  /** Chrome: persistent rail, bounded overlay drawer (qualified DS Drawer contained), or full-screen rail. */
  layout: PortfolioPaneLayout;
  /** Drawer visibility (drawer layout only). */
  drawerOpen?: boolean;
  /** Notified when the drawer requests close (Escape, backdrop, close button). The host owns the visibility state. */
  onDrawerClose?: () => void;
  /** Authorized navigation snapshot. */
  nodes: PaneItem[];
  words?: PaneWords;
  emptyLabel?: string;
  omittedLabel?: string;
  legend?: string;
  /** Expanded disclosure keys. */
  expanded?: string[];
  /** Selected scope key. */
  selectedKey?: string | null;
  onToggle?: (key: string, expanded: boolean) => void;
  onSelect?: (key: string) => void;
  onOpenConversation?: (key: string) => void;
  /** Open an available conversation when its row is activated, after selecting its scope. */
  openOnActivate?: boolean;
  /** Inspected scope and its display label. */
  scope: PaneScope | null;
  scopeLabel: string;
  activeTab: ActiveTab;
  decisions: PaneRow[];
  tracking: PaneRow[];
  /** Coverage of the selected scope and tab. Explicitly pass unavailable for unsupported sources. */
  sourceState?: 'ready' | 'loading' | 'partial' | 'unavailable';
  onTabChange?: (tab: ActiveTab) => void;
  onAnswer?: (id: string) => void;
  onOpenDossier?: (id: string) => void;
  onRetry?: () => void;
};
