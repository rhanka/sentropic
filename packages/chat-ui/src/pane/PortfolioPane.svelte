<script lang="ts">
  import { Drawer, NavShell, PanelSection, PanelStack } from '@sentropic/design-system-svelte';
  import PaneActivity from './PaneActivity.svelte';
  import PaneTree from './PaneTree.svelte';
  import type { PaneTreeNode } from './tree.js';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  export type PortfolioPaneLayout = 'rail' | 'drawer' | 'fullscreen';
  type Props = {
    layout: PortfolioPaneLayout; drawerOpen?: boolean; onDrawerClose?: () => void;
    nodes: PaneTreeNode[]; expanded?: string[]; selectedKey?: string | null;
    onToggle?: (key: string, expanded: boolean) => void; onSelect?: (key: string) => void;
    onOpenConversation?: (key: string) => void;
    scope: PaneScope; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: 'ready' | 'loading' | 'partial' | 'unavailable';
    onTabChange?: (tab: ActiveTab) => void; onAnswer?: (id: string) => void;
    onOpenDossier?: (id: string) => void; onRetry?: () => void;
  };
  let { layout, drawerOpen = true, onDrawerClose, nodes, expanded = [], selectedKey = null, onToggle, onSelect,
    onOpenConversation, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready',
    onTabChange, onAnswer, onOpenDossier, onRetry }: Props = $props();
</script>

{#snippet tree()}
  <div data-zone="tree" class="paneTree">
    <PaneTree {nodes} {expanded} {selectedKey} {onToggle} {onSelect} {onOpenConversation} />
  </div>
{/snippet}
{#snippet activity()}
  <div data-zone="activity" class="paneActivity">
    <PaneActivity {scope} {scopeLabel} {activeTab} {decisions} {tracking} {sourceState} {onTabChange} {onAnswer} {onOpenDossier} {onRetry} />
  </div>
{/snippet}
{#snippet chrome()}
  <PanelStack shape="split-primary" primary="portfolios" label="Portfolios">
    <PanelSection id="portfolios" label="Portfolios">
      {@render tree()}
    </PanelSection>
  </PanelStack>
{/snippet}

{#if layout === 'drawer'}
  <!-- Bounded overlay: the qualified DS Drawer `contained` surface keeps the backdrop
    inside this positioned pane (no private-DOM reach). Fullscreen uses rail chrome;
    the host places it beside the conversation (F9 deferral, recorded in the PR #1104 body). -->
  <div data-layout="drawer" class="pane">
    <Drawer open={drawerOpen} contained side="left" title="Portfolios" onclose={() => onDrawerClose?.()}>
      {#snippet children()}
        <NavShell variant="rail" label="Portfolio pane">
          {#snippet children()}
            {@render chrome()}
          {/snippet}
          {#snippet footer()}
            {@render activity()}
          {/snippet}
        </NavShell>
      {/snippet}
    </Drawer>
  </div>
{:else}
  <div data-layout={layout} class="pane">
    <NavShell variant="rail" title="Portfolios" label="Portfolio pane">
      {#snippet children()}
        {@render chrome()}
      {/snippet}
      {#snippet footer()}
        {@render activity()}
      {/snippet}
    </NavShell>
  </div>
{/if}

<style>
  /* Owner 30/11: the activity zone keeps 50% of the pane height and scrolls
    apart from the tree. Sizing lives here (never inline) against this
    positioned container, so every layout (rail, bounded drawer, fullscreen)
    shares the same split. */
  .pane { position: relative; overflow: hidden; height: 100%; container-type: size; }
  .paneTree { min-height: 0; overflow-y: auto; }
  .paneActivity { height: 50cqh; min-height: 0; overflow-y: auto; }
</style>
