<script lang="ts">
  import { Bot, CircleCheck, CircleDashed } from '@lucide/svelte';
  import type { ReaderRow } from '../reader-comments.ts';
  import { commentOriginLabel } from '../comment-labels.ts';
  import { locale } from '../locale.ts';

  let { row, actorId, brief = false }: { row?: ReaderRow; actorId: string; brief?: boolean } = $props();
  const label = $derived(commentOriginLabel(row?.origin, row?.approval,
    row?.authorship.author.displayLabel ?? '', actorId, $locale, brief));
  const Icon = $derived(row?.origin === 'ai' ? Bot : row?.approval ? CircleCheck : CircleDashed);
</script>

{#if label}
  <div class="origin" class:brief>
    <span class="icon"><Icon size={14} aria-hidden="true"/></span>
    <span>{label.text}{#if label.date}{' '}<time datetime={row?.approval?.at}>{label.date}</time>{/if}</span>
  </div>
{/if}

<style>
  .origin {display:grid; grid-template-columns:24px minmax(0,1fr); gap:7px;
    color:var(--muted); font-size:11px; line-height:16px; overflow-wrap:anywhere; margin-top:4px}
  .brief {margin-top:0}
  .icon {display:flex; justify-content:center; padding-top:1px}
  time {white-space:nowrap}
</style>
