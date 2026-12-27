<script lang="ts">
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import { translate } from '../locale.ts';
  import type { Item, Pick } from './port.ts';
  import { locate } from './geometry.ts';
  import { describe, describeItem } from './labels.ts';
  import Thumbnail from './Thumbnail.svelte';

  let { items, hover, pick, active, anchors }: {
    items: Item[]; hover?: Item; pick?: Pick; active?: ReviewAnchor; anchors: ReviewAnchor[];
  } = $props();
  const selected = $derived(pick?.anchor ?? active);
  const where = $derived(selected && locate(items,selected));
  const outline = $derived(hover?.box ?? (!where?.points && where?.box));
</script>

<svg class="review-marks" aria-hidden="true">
  {#each pick ? [pick.anchor] : anchors as anchor}
    {#if anchor.kind !== 'block'}
      {@const location = locate(items,anchor)}
      {#if location?.points}
        <polygon class:text={anchor.kind === 'text'} class:selected={anchor === selected}
          points={location.points.map(p => p.join(',')).join(' ')}/>
      {/if}
    {/if}
  {/each}
  {#if outline}
    <rect x={outline.left} y={outline.top} width={outline.width} height={outline.height}/>
    {#if hover}
      <text x={Math.max(4,outline.left)} y={outline.top > 24 ? outline.top - 6 : outline.top + 15}>
        {describeItem(hover,$translate)}
      </text>
    {/if}
  {/if}
</svg>
{#if selected && !where && !pick}
  <div class="review-missing" role="status">
    {$translate('Repère à revoir','Anchor needs review')}
    {#if selected.image}<Thumbnail image={selected.image} label={describe(selected,$translate)}/>{/if}
  </div>
{/if}
