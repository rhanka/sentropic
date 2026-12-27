<script lang="ts">
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import { translate } from '../locale.ts';
  import type { Item, Pick } from './port.ts';
  import { locate } from './geometry.ts';
  import { describeItem } from './labels.ts';

  let { items, hover, pick, active, widen }: {
    widen: () => void;
    items: Item[]; hover?: Item; pick?: Pick; active?: ReviewAnchor;
  } = $props();
  const selected = $derived(pick?.anchor ?? active);
  const where = $derived(selected && locate(items,selected));
  const outline = $derived(hover?.box ?? (!where?.points && where?.box));
</script>

<svg class="review-marks">
  {#if where?.points}
    <polygon class:text={selected?.kind === 'text'} class:selected
      points={where.points.map(p => p.join(',')).join(' ')}/>
  {/if}
  {#if outline}
    <rect x={outline.left} y={outline.top} width={outline.width} height={outline.height}/>
    {#if pick && pick.choices.length > 1}
      <foreignObject x={outline.left} y={outline.top} width={outline.width} height={outline.height}>
        <button class="review-widen" aria-label={$translate('Élargir','Widen')} onclick={widen}></button>
      </foreignObject>
    {/if}
    {#if hover}
      <text aria-hidden="true" x={Math.max(4,outline.left)} y={outline.top > 24 ? outline.top - 6 : outline.top + 15}>
        {describeItem(hover,$translate)}
      </text>
    {/if}
  {/if}
</svg>
