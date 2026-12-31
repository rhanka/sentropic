<script lang="ts">
  import { getContext, tick, untrack } from 'svelte';
  import { Button, CommentComposer, IconButton, resolveReviewLabels, type ThreadPanelProps } from '@sentropic/design-system-svelte';
  import { canEditOrDeleteComment, type ReviewThread } from '@sentropic/design-system-review-core';
  import { ArrowLeft, CheckCheck, CircleAlert, Pencil, Trash, Undo2, X } from '@lucide/svelte';
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import { locale, translate } from '../locale.ts';
  import { CommentsRequestError } from '../reader-comments.ts';
  import { describeItem, limitedLabel } from './labels.ts';
  import { cycle } from './focus.ts';
  import Byline from './Byline.svelte';
  import DialogActions from '../DialogActions.svelte';
  import Thumbnail from './Thumbnail.svelte';
  import Origin from './Origin.svelte';
  import {
    approveCommentContext, commentAgentLabel, commentApprovalLabels, commentOriginContext, type ApproveComment, type CommentOriginView,
  } from '../comment-labels.ts';

  const commentOrigin = getContext<CommentOriginView | undefined>(commentOriginContext);
  const approvalAction = getContext<(() => ApproveComment | undefined) | undefined>(approveCommentContext);
  const approvalId = $props.id();
  let { thread, props, number, place, orphan, back, reveal }: {
    thread: ReviewThread; props: ThreadPanelProps; number: number; place: string;
    orphan: boolean; back: () => void; reveal: () => void;
  } = $props();
  const lookup = getContext<(key?: string) => { anchor: ReviewAnchor; missing: boolean; limited: boolean } | undefined>('pages-review');
  const review = getContext<{
    threadDraftKey: (id: string) => string;
    getDraftBody: (key: string) => string;
    setDraft: (key: string, text: string) => void;
    clearDraft: (key: string) => void;
  } | undefined>('pages-panel');
  const draftKey = $derived(review?.threadDraftKey(thread.threadId) ?? '');
  const saved = $derived(lookup(thread.threadId));
  const labels = $derived(resolveReviewLabels(props.labels));
  const closed = $derived(thread.state === 'closed');
  const action = $derived(closed ? props.onReopen : props.onResolve);
  let messages: HTMLDivElement;
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let editing = $state<string>();
  let deleting = $state<string>();
  let approving = $state<string>();
  let approvalDismissed = $state<string>();
  let approvalAlert = $state<{ id: string; outcome: 'changed' | 'failed' | 'hiddenCharacters' }>();

  async function approve(id: string, revision: string, body: string, createdAt: string, button: HTMLElement) {
    const submit = approvalAction?.();
    if (busy || editing || deleting || closed || !submit) return;
    const row = button.closest('.message');
    busy = true;
    approving = id;
    approvalAlert = undefined;
    notice = '';
    let outcome: 'approved' | 'changed';
    try {
      outcome = await submit(id, revision, body);
      if (outcome === 'approved') notice = commentApprovalLabels($locale, createdAt).approved;
      else approvalAlert = { id, outcome };
    } catch (cause) {
      approvalAlert = { id, outcome: cause instanceof CommentsRequestError && cause.code === 'hidden_characters'
        ? 'hiddenCharacters' : 'failed' };
      return;
    } finally {
      busy = false;
      approving = undefined;
    }
    await tick();
    if (document.activeElement !== button && document.activeElement !== document.body) return;
    const edit = row?.querySelector<HTMLElement>('[data-comment-edit]');
    const text = row?.querySelector<HTMLElement>('.body');
    (outcome === 'approved' ? edit ?? text : text)?.focus();
  }
  function cancel() {
    const id = editing ?? deleting;
    editing = deleting = undefined;
    error = '';
    void tick().then(() => {
      const row = Array.from(messages.querySelectorAll<HTMLElement>('[data-comment-id]'))
        .find(node => node.dataset.commentId === id);
      row?.querySelector('button')?.focus();
    });
  }
  async function save(id: string, body: string) {
    if (busy || !props.onEditComment || closed) throw new Error($translate('Modification impossible.','Editing unavailable.'));
    busy = true;
    try {
      await props.onEditComment(id,body);
      cancel();
    } finally { busy = false; }
  }
  async function remove(id: string) {
    if (busy || !props.onDeleteComment || deleting !== id) return;
    busy = true;
    error = '';
    try {
      await props.onDeleteComment(id);
      deleting = undefined;
      if (thread.comments.length === 1 && thread.comments[0].id === id) back();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : $translate('Suppression impossible.','Deletion failed.');
    } finally { busy = false; }
  }
  function confirm(id: string) {
    deleting = id;
    void tick().then(() => messages.querySelector<HTMLButtonElement>('.confirm [data-modal-initial-focus]')?.focus());
  }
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
      review?.clearDraft(draftKey);
      notice = labels.replyPosted;
      await tick();
      messages?.scrollTo(0,messages.scrollHeight);
    } finally { busy = false; }
  }
</script>

<div class="bar">
  <IconButton size="sm" disabled={busy} aria-label={labels.panelAllThreads} title={labels.panelAllThreads} onclick={back}><ArrowLeft size={16}/></IconButton>
  {#if action}
    <Button size="sm" variant="secondary" disabled={busy || !!editing || !!deleting} onclick={change}>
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
    {@const originRow = commentOrigin?.(message.id)}
    {@const own = !closed && canEditOrDeleteComment(message,props.currentUser)}
    <div class="message" data-comment-id={message.id}>
      <div class="meta">
        <Byline {message} {mine} hideEdited={!!originRow?.approval}
          agentLabel={commentAgentLabel(originRow?.origin, message.authorship.author.displayLabel, $locale)}/>
        {#if !editing && !deleting && (own || props.canModerate)}
          <div class="controls">
            {#if own && props.onEditComment}
              <IconButton size="sm" disabled={busy} aria-label={labels.editComment} title={labels.editComment} data-comment-edit
                onclick={() => { editing = message.id; error = ''; }}><Pencil size={14}/></IconButton>
            {/if}
            {#if props.onDeleteComment}
              <IconButton size="sm" disabled={busy} aria-label={labels.deleteComment} title={labels.deleteComment}
                onclick={() => confirm(message.id)}><Trash size={14}/></IconButton>
            {/if}
          </div>
        {/if}
      </div>
      <Origin row={originRow} actorId={props.currentUser.actorId}/>
      {#if editing === message.id}
        <div class="review-entry" role="dialog" tabindex="-1" aria-label={labels.editComment}
          onkeydown={event => {
            if (event.key === 'Escape') {
              event.preventDefault();
              if (!busy) cancel();
            } else cycle(event);
          }}>
          <CommentComposer author={props.currentUser} {labels} layout="reply" trapFocus={false} label={labels.editComment}
            initialBody={message.body} submitLabel={labels.save} onCancel={cancel}
            onSubmit={body => save(message.id,body)}/>
          <span>{$translate('Ctrl + Entrée','Ctrl + Enter')}</span>
          <IconButton aria-label={labels.cancel} title={labels.cancel} disabled={busy} onclick={cancel}><X size={16}/></IconButton>
        </div>
      {:else}
        <p class="body" class:mine tabindex="-1">{message.body}</p>
        {#if deleting === message.id}
          {@const title = $translate('Supprimer ce message ?', 'Delete this message?')}
          <div class="confirm" role="dialog" tabindex="-1" aria-label={title} onkeydown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            if (!busy) cancel();
          }}>
            <div class="confirm-title"><Trash size={16} aria-hidden="true" /><span>{title}</span></div>
            <div class="controls">
              <DialogActions size="sm" danger {busy} onaccept={() => remove(message.id)} ondismiss={cancel} />
            </div>
          </div>
        {:else if mine && !closed && !editing && !deleting && approvalDismissed !== message.id && approvalAction?.() &&
          originRow?.origin === 'ai' && originRow.revision && originRow.body === message.body}
          {@const copy = commentApprovalLabels($locale, message.createdAt)}
          {@const helpId = approvalId + '-' + message.id}
          {@const alert = approvalAlert?.id === message.id ? approvalAlert.outcome : undefined}
          {@const revision = originRow.revision}
          <div class="approval">
            {#if alert}
              <span id={helpId} role="alert"><CircleAlert size={14} aria-hidden="true"/><span>{copy[alert]}</span></span>
            {/if}
            <div class="controls">
              <DialogActions size="sm" {busy} acceptLabel={copy.name} acceptBusy={approving === message.id}
                acceptDescribedBy={alert ? helpId : undefined}
                onaccept={event => approve(message.id, revision, message.body, message.createdAt, event.currentTarget)}
                ondismiss={() => { approvalDismissed = message.id; }} />
            </div>
          </div>
        {/if}
      {/if}
    </div>
  {/each}
</div>
{#if closed}
  <div class="foot"><CheckCheck size={16}/>{$translate('Fil résolu','Resolved thread')}</div>
{:else if props.onReply}
  <div class="reply" hidden={!!editing || !!deleting} data-draft-key={draftKey}>
    <CommentComposer author={props.currentUser} {labels} layout="reply" autofocus={false} trapFocus={false}
      label={labels.replyLabel} placeholder={labels.replyPlaceholder} submitLabel={labels.replySubmit}
      initialBody={untrack(() => review?.getDraftBody(draftKey) ?? '')}
      onDraftChange={(body) => review?.setDraft(draftKey, body)}
      clearOnSubmit onSubmit={reply}/>
  </div>
{/if}

<style>
  .meta,.controls,.confirm {display:flex; align-items:center; gap:4px}
  .meta,.confirm {justify-content:space-between}
  .confirm {margin-block:8px; flex-wrap:wrap}
  .confirm-title {display:grid; justify-items:center; gap:4px}
  .approval {display:flex; align-items:center; justify-content:flex-end; gap:8px; flex-wrap:wrap;
    margin:8px 0 6px auto; max-width:85%;
    --st-component-button-anatomy-density-sm-fontSize:12px}
  .approval > [role=alert] {flex:1 1 100%; display:flex; gap:6px; justify-content:flex-end;
    font-size:11px; line-height:16px; color:var(--st-semantic-text-primary); font-weight:550; text-wrap:balance}
  .approval .controls {display:flex; align-items:center; gap:4px}
  .approval > [role=alert] :global(svg) {flex:none; margin-top:1px}
  .approval :global(button) {flex:none; white-space:nowrap}
  .approval :global(button.st-button--sm) {min-height:36px}
  .approval :global(button[aria-disabled=true]) {cursor:progress; opacity:.55}
  .bar,.foot,.location {display:flex; align-items:center; gap:7px}
  .bar,.confirm {--st-component-button-anatomy-density-sm-controlHeight:32px; --st-component-button-anatomy-density-sm-fontSize:12px;
    --st-component-button-anatomy-density-sm-paddingBlock:0px}
  .bar {padding:5px 12px; border-block:1px solid var(--line)}
  .bar :global(button:first-child) {margin-right:auto}
  :is(.bar,.confirm) :global(button.st-button--sm) {min-height:32px; white-space:nowrap}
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
