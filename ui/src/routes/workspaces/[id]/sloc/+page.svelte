<script lang="ts">
  import { page } from '$app/stores';
  import { Alert, Badge, Button, Card } from '@sentropic/design-system-svelte';
  import SlocPrDrawer from '$lib/components/SlocPrDrawer.svelte';
  import SlocPrTable from '$lib/components/SlocPrTable.svelte';
  import {
    fetchSlocPrs, fetchSlocSeries, fetchSlocSummary, formatSlocCell,
    type SlocBasis, type SlocGranularity, type SlocPrItem, type SlocPrsResponse,
    type SlocPrStateFilter, type SlocSeriesResponse, type SlocSummaryResponse,
  } from '$lib/git-sloc-client';

  let granularity = $state<SlocGranularity>('day');
  let basis = $state<SlocBasis>('default_branch');
  let prState = $state<SlocPrStateFilter>('all');
  let prCursor = $state<string | undefined>(undefined);
  let summary = $state<SlocSummaryResponse | null>(null);
  let series = $state<SlocSeriesResponse | null>(null);
  let prs = $state<SlocPrsResponse | null>(null);
  let selectedPr = $state<SlocPrItem | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(false);

  const workspaceId = $derived($page.params.id ?? '');
  const maxChurn = $derived(
    Math.max(1, ...(series?.items ?? []).map((b) =>
      b.byClass.prod.added + b.byClass.test.added + b.byClass.docs.added + b.byClass.generated.added)),
  );

  async function loadData(wsId: string, g: SlocGranularity, b: SlocBasis, st: SlocPrStateFilter, cur?: string) {
    if (!wsId) return;
    loading = true; error = null;
    try {
      const [sumRes, serRes, prRes] = await Promise.all([
        fetchSlocSummary(wsId, b), fetchSlocSeries(wsId, g, b), fetchSlocPrs(wsId, st, cur),
      ]);
      summary = sumRes; series = serRes; prs = prRes;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Unable to load SLOC metrics.';
    } finally {
      loading = false;
    }
  }

  $effect(() => { void loadData(workspaceId, granularity, basis, prState, prCursor); });
</script>

<section class="mx-auto max-w-6xl space-y-4 p-6" data-testid="git-live-sloc-page">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="flex items-center gap-2">
      <h1 class="text-xl font-semibold">Git Live SLOC</h1>
      {#if summary}
        <Badge tone={summary.freshness.state === 'current' ? 'success' : 'warning'}>{summary.freshness.state}</Badge>
        <Badge tone="neutral">{summary.rulesVersion}</Badge>
      {/if}
    </div>
    <div class="flex flex-wrap items-center gap-2">
      {#each (['day', 'week', 'month'] as const) as g}
        <Button size="sm" variant={granularity === g ? 'primary' : 'secondary'} onclick={() => { granularity = g; }}>{g}</Button>
      {/each}
      {#each (['default_branch', 'merged_prs'] as const) as b}
        <Button size="sm" variant={basis === b ? 'primary' : 'ghost'} onclick={() => { basis = b; }}>{b}</Button>
      {/each}
    </div>
  </div>

  {#if error}
    <Alert tone="error" title="SLOC unavailable" message={error} />
  {:else if summary?.status === 'unsupported'}
    <Alert
      tone="info"
      title="Hosted SLOC storage pending (GL6)"
      message={summary.unsupported?.remediation ?? 'Hosted SLOC storage is unavailable.'}
    />
  {/if}

  {#if summary?.basisNote}
    <Alert tone="info" title="Calendar basis note" message={summary.basisNote} />
  {/if}

  <Card>
    <div class="grid grid-cols-2 gap-4 p-4 sm:grid-cols-4">
      <div><div class="text-xs opacity-70">Prod added</div><div class="text-lg font-semibold">{formatSlocCell(summary?.totals?.prod.added)}</div></div>
      <div><div class="text-xs opacity-70">Test added</div><div class="text-lg font-semibold">{formatSlocCell(summary?.totals?.test.added)}</div></div>
      <div><div class="text-xs opacity-70">Docs added</div><div class="text-lg font-semibold">{formatSlocCell(summary?.totals?.docs.added)}</div></div>
      <div><div class="text-xs opacity-70">Generated added</div><div class="text-lg font-semibold">{formatSlocCell(summary?.totals?.generated.added)}</div></div>
    </div>
  </Card>

  {#if !loading && series && series.items.length > 0}
    <Card>
      <div class="space-y-2 p-4" data-testid="sloc-stacked-chart">
        {#each series.items as item}
          <div class="flex items-center gap-3 text-xs">
            <span class="w-24 shrink-0 font-mono">{item.bucketStart}</span>
            <div class="flex h-3 flex-1 overflow-hidden rounded bg-neutral-200">
              <div class="bg-emerald-600" style="width: {(item.byClass.prod.added / maxChurn) * 100}%"></div>
              <div class="bg-sky-500" style="width: {(item.byClass.test.added / maxChurn) * 100}%"></div>
              <div class="bg-amber-500" style="width: {(item.byClass.docs.added / maxChurn) * 100}%"></div>
              <div class="bg-neutral-500" style="width: {(item.byClass.generated.added / maxChurn) * 100}%"></div>
            </div>
          </div>
        {/each}
      </div>
    </Card>
  {/if}

  <SlocPrTable
    items={prs?.items ?? []}
    stateFilter={prState}
    hasMore={prs?.page.hasMore ?? false}
    onFilterChange={(next) => { prState = next; prCursor = undefined; }}
    onSelect={(pr) => { selectedPr = pr; }}
    onNextPage={() => { prCursor = prs?.page.nextCursor ?? undefined; }}
  />
  <SlocPrDrawer pr={selectedPr} rulesVersion={summary?.rulesVersion ?? 'sloc-rules/1'} onClose={() => { selectedPr = null; }} />
</section>
