<script lang="ts">
  import { Badge, Button, Card } from '@sentropic/design-system-svelte';
  import { formatSlocCell, type SlocPrItem } from '$lib/git-sloc-client';

  let {
    pr,
    rulesVersion,
    onClose,
  }: {
    pr: SlocPrItem | null;
    rulesVersion: string;
    onClose: () => void;
  } = $props();
</script>

{#if pr}
  <Card>
    <div class="space-y-3 p-4" data-testid="sloc-pr-drawer">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <h3 class="text-base font-semibold">{pr.repository.owner}/{pr.repository.repo} #{pr.prNumber}</h3>
          <Badge tone={pr.coverage.state === 'current' ? 'success' : 'warning'}>{pr.coverage.state}</Badge>
          <Badge tone="neutral">{rulesVersion}</Badge>
        </div>
        <Button size="sm" variant="ghost" onclick={onClose}>Close</Button>
      </div>
      <div class="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <div><span class="opacity-70">Derivation:</span> <span class="font-mono">{pr.derivation}</span></div>
        <div><span class="opacity-70">Attribution:</span> <span>{pr.attributionStatus}</span></div>
        <div><span class="opacity-70">Reclassified files:</span> <span>{pr.reclassifiedFiles}</span></div>
        <div><span class="opacity-70">Merge strategy:</span> <span>{pr.mergeStrategy ?? '—'}</span></div>
      </div>
      <div class="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
        <div><div class="opacity-70">Prod +/-</div><div>{formatSlocCell(pr.byClass?.prod.added)} / {formatSlocCell(pr.byClass?.prod.deleted)}</div></div>
        <div><div class="opacity-70">Test +/-</div><div>{formatSlocCell(pr.byClass?.test.added)} / {formatSlocCell(pr.byClass?.test.deleted)}</div></div>
        <div><div class="opacity-70">Docs +/-</div><div>{formatSlocCell(pr.byClass?.docs.added)} / {formatSlocCell(pr.byClass?.docs.deleted)}</div></div>
        <div><div class="opacity-70">Generated +/-</div><div>{formatSlocCell(pr.byClass?.generated.added)} / {formatSlocCell(pr.byClass?.generated.deleted)}</div></div>
      </div>
    </div>
  </Card>
{/if}
