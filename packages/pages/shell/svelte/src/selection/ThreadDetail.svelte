<script lang="ts">
  import { getContext, tick } from 'svelte';
  import { Button, CommentComposer, IconButton, resolveReviewLabels, type ThreadPanelProps } from '@sentropic/design-system-svelte';
  import type { ReviewThread } from '@sentropic/design-system-review-core';
  import { ArrowLeft, CheckCheck, Undo2 } from '@lucide/svelte';
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import { translate } from '../locale.ts';
  import { describeItem, limitedLabel } from './labels.ts';
  import Byline from './Byline.svelte';
  import Thumbnail from './Thumbnail.svelte';

  let { thread, props, number, place, orphan, back, reveal }: {
    thread: ReviewThread; props: ThreadPanelProps; number: number; place: string;
    orphan: boolean; back: () => void; reveal: () => void;
  } = $props();
  const lookup = getContext<(key?: string) => { anchor: ReviewAnchor; missing: boolean; limited: boolean } | undefined>('pages-review');
  const saved = $derived(lookup(thread.sectionKey));
  const labels = $derived(resolveReviewLabels(props.labels));
  const closed = $derived(thread.state === 'closed');
  const action = $derived(closed ? props.onReopen : props.onResolve);
  let messages: HTMLDivElement;
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  async function change() {
    if (busy || !action) return;
    busy = true;
    error = notice = '';
    const success = closed ? labels.threadReopened : labels.threadResolved;
    try {
      await action(thread.threadId);
      notice = success;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : $translate('Échec de la mise à jour.','Update failed.');
    } finally { busy = false; }
  }
  async function reply(body: string) {
    if (!props.onReply || closed || busy) throw new Error($translate('Réponse indisponible.','Reply unavailable.'));
    busy = true;
    notice = '';
    try {
      await props.onReply(thread.threadId,body);
      notice = labels.replyPosted;
      await tick();
      messages?.scrollTo(0,messages.scrollHeight);
    } finally { busy = false; }
  }
</script>

<div class="bar">
  <IconButton size="sm" aria-label={labels.panelAllThreads} title={labels.panelAllThreads} onclick={back}><ArrowLeft size={16}/></IconButton>
  {#if action}
    <Button size="sm" variant="secondary" disabled={busy} onclick={change}>
      {#if closed}<Undo2 size={14}/>{labels.reopen}{:else}<CheckCheck size={15}/>{labels.resolve}{/if}
    </Button>
  {/if}
</div>
<span class="sr" role="status">{notice}</span>
{#if error}<p role="alert">{error}</p>{/if}
<div class="scroll" bind:this={messages}>
  <div class="anchor">
    {#if saved?.limited}<strong role="status">{limitedLabel($translate)}</strong>
    {:else if orphan || saved?.missing}<strong role="status">{$translate('Repère à revoir','Anchor needs review')}</strong>{/if}
    <button class="location" disabled={orphan || saved?.limited || saved?.missing} onclick={reveal}>
      <span class="number">{number}</span><span>{place}</span>
    </button>
    {#if saved?.anchor.image}
      <details>
        <summary>{$translate('Repères et image','Anchors and image')}</summary>
        <Thumbnail image={saved.anchor.image} label={place}/>
        {#each saved.anchor.elements.filter(item => !item.excluded) as item}
          <div>{describeItem(item,$translate)}</div>
        {/each}
      </details>
    {/if}
  </div>
  {#each thread.comments as message (message.id)}
    {@const mine = message.author.id === props.currentUser.actorId}
    <div class="message">
      <Byline {message} {mine}/>
      <p class:mine>{message.body}</p>
    </div>
  {/each}
</div>
{#if closed}
  <div class="foot"><CheckCheck size={16}/>{$translate('Fil résolu','Resolved thread')}</div>
{:else if props.onReply}
  <div class="reply">
    <CommentComposer author={props.currentUser} {labels} layout="reply" autofocus={false} trapFocus={false}
      label={labels.replyLabel} placeholder={labels.replyPlaceholder} submitLabel={labels.replySubmit}
      clearOnSubmit onSubmit={reply}/>
  </div>
{/if}

<style>
  .bar,.foot,.location {display:flex; align-items:center; gap:7px}
  .bar {--st-component-button-anatomy-density-sm-controlHeight:32px; --st-component-button-anatomy-density-sm-fontSize:12px;
    --st-component-button-anatomy-density-sm-paddingBlock:0px; padding:5px 12px; border-block:1px solid var(--line)}
  .bar :global(button:first-child) {margin-right:auto}
  .bar :global(button.st-button--sm) {min-height:32px}
  .scroll {flex:1; min-height:0; overflow:auto; overscroll-behavior:contain}
  .anchor {background:var(--st-semantic-surface-subtle)}
  .location {font-family:inherit; width:100%; text-align:left; background:none; border:0; cursor:pointer; overflow-wrap:anywhere;
    color:var(--muted); padding:10px 14px; font-size:12px; line-height:1.5}
  .location span:last-child {display:-webkit-box; -webkit-line-clamp:3; line-clamp:3; -webkit-box-orient:vertical; overflow:hidden}
  strong,details {display:block; padding:0 14px 10px; color:var(--muted); overflow-wrap:anywhere}
  strong {padding-top:10px}
  summary {cursor:pointer}
  .message {padding:12px 14px 4px}
  p {margin:7px 0; font-size:12px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere}
  .mine {background:var(--ink); color:var(--st-semantic-action-primaryText); margin-left:auto;
    width:fit-content; max-width:85%; border-radius:5px; padding:8px 12px}
  .reply,.foot {border-top:1px solid var(--line); padding:10px 14px; --st-tooltip-clampShift:-8px}
  .sr {position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden}
  @media(max-width:47.999rem){.message {padding-block:8px 0} p {margin-block:5px}}
</style>
