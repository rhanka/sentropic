<script lang="ts">
  import { ScopePanel } from '@sentropic/design-system-svelte';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  type Props = {
    scope: PaneScope; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: 'ready' | 'unavailable';
    onTabChange?: (tab: ActiveTab) => void; onAnswer?: (decisionId: string) => void; onOpenDossier?: (decisionId: string) => void;
  };
  let { scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready', onTabChange, onAnswer, onOpenDossier }: Props = $props();
  const ref = $derived(scope.kind === 'portfolio'
    ? { kind: 'portfolio' as const, id: scope.portfolioUlid }
    : scope.kind === 'workspace'
      ? { kind: 'workspace' as const, id: `${scope.tenantId}/${scope.workspaceId}` }
      : { kind: 'agent' as const, id: `${scope.tenantId}/${scope.workspaceId}/${scope.agentRef}` });
  // ScopePanel only marks qualified decisions: unqualified rows stay out of the answer list.
  const qualified = $derived(decisions
    .filter((r) => r.impact === 'blocking' || r.impact === 'awaited')
    .map((r) => ({ id: r.id, title: r.title, severity: (r.impact === 'blocking' ? 'blocking' : 'awaiting') as 'blocking' | 'awaiting' })));
  const tracks = $derived(tracking.map((r) => ({ id: r.id, title: r.title, state: r.state ?? 'open' })));
</script>

<ScopePanel scope={{ ...ref, label: scopeLabel }} {activeTab} decisions={qualified} tracking={tracks} {sourceState} onTabChange={(t) => onTabChange?.(t)} onAnswer={(id) => onAnswer?.(id)} onOpenDossier={(id) => onOpenDossier?.(id)} />
