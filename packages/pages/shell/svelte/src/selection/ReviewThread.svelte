<script lang="ts">
  import { getContext } from 'svelte';
  import { CommentThread, type CommentThreadProps } from '@sentropic/design-system-svelte';
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import { translate } from '../locale.ts';
  import { describe } from './labels.ts';
  import Thumbnail from './Thumbnail.svelte';

  let props: CommentThreadProps = $props();
  const lookup = getContext<(key?: string) => { anchor: ReviewAnchor; missing: boolean } | undefined>('pages-review');
  const saved = $derived(lookup?.(props.thread.sectionKey));
</script>

{#if saved}
  {#if saved.missing}<strong role="status">{$translate('Repère à revoir','Anchor needs review')}</strong>{/if}
  {#if saved.anchor.image}
    <details open={saved.missing}>
      <summary>{$translate('Repères et image','Anchors and image')}</summary>
      <Thumbnail image={saved.anchor.image} label={describe(saved.anchor,$translate)}/>
    </details>
  {/if}
{/if}
<CommentThread {...props} layout="surface"/>
