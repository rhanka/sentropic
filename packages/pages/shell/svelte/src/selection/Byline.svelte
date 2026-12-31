<script lang="ts">
  import { Avatar } from '@sentropic/design-system-svelte';
  import type { ReviewComment } from '@sentropic/design-system-review-core';
  import { locale, translate } from '../locale.ts';

  let { message, mine, hideEdited = false, agentLabel }: {
    message: ReviewComment; mine: boolean; hideEdited?: boolean; agentLabel?: string;
  } = $props();
  const name = $derived(message.authorship.author.displayLabel);
  const date = $derived(new Date(message.createdAt));
  const today = $derived(date.toDateString() === new Date().toDateString());
</script>

<div class="byline">
  <Avatar {name} size="sm" tone={mine ? 'category1' : 'category4'} shape="circle"/>
  <strong>{agentLabel ?? (mine ? $translate('Moi','You') : name)}</strong>
  <time datetime={message.createdAt} title={date.toLocaleString($locale)}>
    {date.toLocaleString($locale, today ? { timeStyle:'short' } : { dateStyle:'short', timeStyle:'short' })}
  </time>
  {#if message.updatedAt && !hideEdited}
    <span title={$translate('Modifié le ','Edited ')+new Date(message.updatedAt).toLocaleString($locale)}>
      {$translate('modifié','edited')}
    </span>
  {/if}
</div>

<style>
  .byline {display:flex; align-items:center; gap:7px; font-size:11px; color:var(--muted); flex-wrap:wrap}
  strong {color:var(--st-semantic-text-primary); font-weight:650; font-size:12px; overflow-wrap:anywhere}
</style>
