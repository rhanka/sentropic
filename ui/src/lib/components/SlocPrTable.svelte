<script lang="ts">
  import { Badge, Button, Card } from '@sentropic/design-system-svelte';
  import { formatSlocCell, type SlocPrItem, type SlocPrStateFilter } from '$lib/git-sloc-client';

  let {
    items,
    stateFilter,
    hasMore,
    onFilterChange,
    onSelect,
    onNextPage,
  }: {
    items: readonly SlocPrItem[];
    stateFilter: SlocPrStateFilter;
    hasMore: boolean;
    onFilterChange: (next: SlocPrStateFilter) => void;
    onSelect: (pr: SlocPrItem) => void;
    onNextPage: () => void;
  } = $props();
</script>

<Card>
  <div class="space-y-3 p-4" data-testid="sloc-pr-table">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-base font-semibold">Pull Requests</h2>
      <div class="flex items-center gap-1">
        {#each (['all', 'open', 'merged', 'closed'] as const) as st}
          <Button size="sm" variant={stateFilter === st ? 'primary' : 'ghost'} onclick={() => onFilterChange(st)}>{st}</Button>
        {/each}
      </div>
    </div>

    <div class="overflow-x-auto">
      <table class="w-full text-left text-xs">
        <thead>
          <tr class="border-b opacity-70">
            <th class="py-2">PR</th><th class="py-2">State</th><th class="py-2">Prod</th>
            <th class="py-2">Test</th><th class="py-2">Docs</th><th class="py-2">Generated</th>
            <th class="py-2">Coverage</th>
          </tr>
        </thead>
        <tbody>
          {#each items as item}
            <tr class="cursor-pointer border-b hover:bg-neutral-50" onclick={() => onSelect(item)}>
              <td class="py-2 font-mono">#{item.prNumber}</td>
              <td class="py-2"><Badge tone="neutral">{item.state}</Badge></td>
              <td class="py-2">{formatSlocCell(item.byClass?.prod.added)}</td>
              <td class="py-2">{formatSlocCell(item.byClass?.test.added)}</td>
              <td class="py-2">{formatSlocCell(item.byClass?.docs.added)}</td>
              <td class="py-2">{formatSlocCell(item.byClass?.generated.added)}</td>
              <td class="py-2">
                <Badge tone={item.coverage.state === 'current' ? 'success' : 'warning'}>{item.coverage.state}</Badge>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    {#if hasMore}
      <div class="flex justify-end">
        <Button size="sm" variant="secondary" onclick={onNextPage}>Load next page</Button>
      </div>
    {/if}
  </div>
</Card>
