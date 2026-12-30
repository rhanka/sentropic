<script lang="ts">
  import { Button, CommentComposer, IconButton, REVIEW_LABELS_FR } from '@sentropic/design-system-svelte';
  import { onMount, tick, untrack } from 'svelte';
  import type { CollaborationActor } from '@sentropic/design-system-review-core';
  import { X } from '@lucide/svelte';
  import { locale, translate } from '../locale.ts';
  import { encodePin, validAnchor, type ElementRef, type ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import type { Item, Pick } from './port.ts';
  import { locate } from './geometry.ts';
  import { describe, describeItem, roleLabel } from './labels.ts';
  import { toggleElement } from './shapes.js';
  import { cycle } from './focus.ts';
  import Thumbnail from './Thumbnail.svelte';
  import DraftKept from './DraftKept.svelte';

  let { pick = $bindable(), items, author, submit, close, lock, draftKey = '', initialBody = '', onDraftChange, kept = false, resumeDraft }: {
    lock: () => void;
    pick: Pick; items: Item[]; author: CollaborationActor;
    submit: (body: string) => Promise<void>; close: () => void;
    draftKey?: string; initialBody?: string; onDraftChange?: (body: string) => void; kept?: boolean;
    resumeDraft: (key: string) => void;
  } = $props();
  const title = $derived($translate('Nouveau commentaire','New comment'));
  const cancel = $derived($translate('Annuler','Cancel'));
  const anchor = $derived(pick.anchor);
  const where = $derived(locate(items,anchor));
  const text = $derived(describe(anchor,$translate));
  const valid = $derived(validAnchor(anchor,anchor.context.version) && new TextEncoder().encode(encodePin(anchor)).length <= 8192);
  let dialog: HTMLDivElement;
  let autofocus = $state(false);
  let editing = $state(false);
  onMount(() => {
    if (confirm) dialog.querySelector<HTMLButtonElement>('.confirm button')?.focus({ preventScroll:true });
    // Let the overlay and dialog mount before focus asks for their layout.
    let timer: ReturnType<typeof setTimeout>;
    const id = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        const at = document.activeElement;
        autofocus = confirm || (!dialog.contains(at) &&
          !at?.closest?.('input, textarea, select, [contenteditable], [role=dialog]'));
      },0);
    });
    return () => { cancelAnimationFrame(id); clearTimeout(timer); };
  });
  let busy = $state(false);
  let confirm = $state(untrack(() => pick.anchor.kind === 'block' && !initialBody && matchMedia('(max-width:47.999rem)').matches));
  const depth = $derived(pick.choices.findIndex(item =>
    anchor.elements[0].role === item.role && anchor.elements[0].path === item.path));
  export function step(delta: number) {
    const next = pick.choices[depth + delta];
    if (!busy && next) level(next);
  }
  export function back() {
    if (busy) return;
    if (depth > 0) step(-1);
    else close();
  }
  function level(item: ElementRef) {
    lock();
    void tick().then(() => dialog.querySelector<HTMLButtonElement>('nav [aria-pressed=true]')?.focus({ preventScroll:true }));
    const points = anchor.container.points;
    pick = { ...pick, anchor: { ...anchor, container:{path:item.path,points}, elements:[{...item,points,share:1}] } };
  }
  function toggle(item: Item) {
    if (!where?.points) return;
    pick = { ...pick, anchor: toggleElement(anchor,item,where.points) };
  }
  async function send(body: string) {
    if (busy || !valid) return;
    busy = true;
    try { await submit(body); } finally { busy = false; }
  }
  function openKeptDraft() {
    const field = dialog.querySelector('textarea');
    field?.focus();
    if (field && field === document.activeElement) resumeDraft(draftKey);
  }
</script>

<div bind:this={dialog} onkeydown={cycle} oninput={lock} onpointerdown={lock} data-draft-key={draftKey}
  role="dialog" tabindex="-1" aria-label={title} class="review-draft">
  <header><strong>{title}</strong><span>{author.displayLabel}</span>
    <IconButton aria-label={$translate('Fermer','Close')} disabled={busy} onclick={close}><X size={17}/></IconButton>
  </header>
  {#if kept}
    <DraftKept {draftKey} disabled={busy} open={openKeptDraft}/>
  {/if}
  {#if pick.choices.length > 1}
    <nav aria-label={$translate('Niveau du bloc','Block level')}>
      {#each pick.choices as item, i}
        {#if i}›{/if}
        <button disabled={busy} aria-pressed={depth === i}
          onclick={() => level(item)}>{roleLabel(item.role,$translate)}</button>
      {/each}
    </nav>
  {/if}
  {#if confirm}
    <div class="confirm"><span>{text}</span>
      <Button size="sm" onclick={() => confirm = false}>{$translate('Commenter','Comment')}</Button>
    </div>
  {:else}
  <div class="quote">{text}</div>
  {#if anchor.image}
    <Thumbnail image={anchor.image} label={text}/>
    <details bind:open={editing}>
      <summary>{$translate('Modifier la sélection','Edit selection')}</summary>
      {#each editing ? items : [] as item}
        {@const hit = anchor.elements.find(e => e.path === item.path)}
        <label><input type="checkbox" disabled={busy || !where || (!hit && anchor.elements.length >= 32) ||
            (!!hit?.share && !hit.excluded && anchor.elements.filter(e => e.share && !e.excluded).length === 1)} checked={!!hit && !hit.excluded}
          onchange={() => toggle(item)}/>{describeItem(item,$translate)}</label>
      {/each}
    </details>
  {/if}
  <div class="review-entry">
    <CommentComposer {author} layout="reply" trapFocus={false} {autofocus} {initialBody} {onDraftChange}
      labels={$locale === 'fr' ? REVIEW_LABELS_FR : undefined}
      anchorError={valid ? null : $translate('Réduisez la sélection.','Reduce the selection.')}
      submitLabel={$translate('Publier','Post')} onCancel={back} onSubmit={send}/>
    <span>{$translate('Ctrl + Entrée','Ctrl + Enter')}</span>
    <IconButton aria-label={cancel} title={cancel} disabled={busy} onclick={close}><X size={16}/></IconButton>
  </div>
  {/if}
</div>
