<script lang="ts">
  import { NavShell, PanelSection, PanelStack } from '@sentropic/design-system-svelte';
  import PaneActivity from './PaneActivity.svelte';
  import PaneTree from './PaneTree.svelte';
  import type { PaneTreeNode } from './tree.js';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  export type PortfolioPaneLayout = 'rail' | 'drawer' | 'fullscreen';
  type Props = {
    layout: PortfolioPaneLayout; drawerOpen?: boolean;
    nodes: PaneTreeNode[]; expanded?: string[]; selectedKey?: string | null;
    onToggle?: (key: string, expanded: boolean) => void; onSelect?: (key: string) => void;
    onOpenConversation?: (key: string) => void;
    scope: PaneScope; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: 'ready' | 'unavailable';
    onTabChange?: (tab: ActiveTab) => void; onAnswer?: (id: string) => void; onOpenDossier?: (id: string) => void;
  };
  let { layout, drawerOpen = true, nodes, expanded = [], selectedKey = null, onToggle, onSelect,
    onOpenConversation, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready',
    onTabChange, onAnswer, onOpenDossier }: Props = $props();
  const variant = $derived(layout === 'drawer' ? 'drawer' as const : 'rail' as const);
</script>

<div data-layout={layout} style="position: relative; overflow: hidden; height: 100%; container-type: size;">
  <NavShell variant={variant} title="Portfolios" label="Portfolio pane" side="left" open={drawerOpen}>
    {#snippet children()}
      <PanelStack shape="split-primary" primary="portfolios" label="Portfolios">
        <PanelSection id="portfolios" label="Portfolios">
          <PaneTree {nodes} {expanded} {selectedKey} {onToggle} {onSelect} {onOpenConversation} />
        </PanelSection>
      </PanelStack>
    {/snippet}
    {#snippet footer()}
      <!-- Owner 30/11: activity keeps 50% of pane height, scrolling apart from the tree. -->
      <div data-activity style="height: 50cqh; min-height: 0; overflow-y: auto;">
        <PaneActivity {scope} {scopeLabel} {activeTab} {decisions} {tracking} {sourceState} {onTabChange} {onAnswer} {onOpenDossier} />
      </div>
    {/snippet}
  </NavShell>
</div>

<style>
  /* Bounded drawer: hold the Drawer backdrop inside this positioned pane (DS REQ-R7-28 host half). */
  div[data-layout='drawer'] :global(.st-drawer__backdrop) { position: absolute; }
</style>
