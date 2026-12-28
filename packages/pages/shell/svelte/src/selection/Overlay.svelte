<script lang="ts">
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import { translate } from '../locale.ts';
  import type { Item, Pick } from './port.ts';
  import { locate } from './geometry.ts';
  import { hoverLabel } from './labels.ts';

  let { items, hover, pick, active, widen }: {
    widen: () => void;
    items: Item[]; hover?: Item; pick?: Pick; active?: ReviewAnchor;
  } = $props();
  const selected = $derived(pick?.anchor ?? active);
  const where = $derived(selected && locate(items,selected));
  const outline = $derived(hover?.box ?? (!where?.points && where?.box));
  let frameHeight = $state(0);
  const labelY = $derived.by(() => {
    if (!hover) return;
    const { top, height } = hover.box;
    if (hover.table || hover.role === 'table' || hover.role === 'row') return Math.max(20, top + 20);
    // Leave room on both sides of the text baseline for the glyphs and their stroke.
    const ascent = 20, descent = 10;
    if (top >= ascent + descent) return top - descent;
    if (top + height + ascent + descent <= frameHeight) return top + height + ascent;
  });
</script>

<svg class="review-marks" bind:clientHeight={frameHeight}>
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
    {#if hover && labelY !== undefined}
      <text aria-hidden="true" x={Math.max(6,outline.left + 6)} y={labelY}>
        {hoverLabel(hover,$translate)}
      </text>
    {/if}
  {/if}
</svg>
