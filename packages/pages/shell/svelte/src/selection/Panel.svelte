<script lang="ts">
  import { getContext, tick, untrack } from 'svelte';
  import { Button, CommentComposer, IconButton, Menu, MenuPopover, Tabs, Tooltip, type ThreadPanelProps } from '@sentropic/design-system-svelte';
  import type { ReviewThread } from '@sentropic/design-system-review-core';
  import { Bot, CircleDashed, Clock, MessageSquare, Pause, Play, X } from '@lucide/svelte';
  import { locale, translate } from '../locale.ts';
  import Byline from './Byline.svelte';
  import DraftKept from './DraftKept.svelte';
  import Origin from './Origin.svelte';
  import { commentOriginContext, followActionFailed, followView, type CommentOriginView, type FollowActionKind } from '../comment-labels.ts';
  import type { ReaderFollowState } from '../reader-follow.ts';
  import ReviewThreadView from './ThreadDetail.svelte';

  let props: ThreadPanelProps = $props();
  const commentOrigin = getContext<CommentOriginView | undefined>(commentOriginContext);
  const review = getContext<{
    pageLabel: string;
    registerPage: (open: () => void) => () => void;
    pageOnly: boolean;
    canWrite: boolean;
    submitPage: (body: string) => Promise<void>;
    number: (id: string) => number;
    hover: (id?: string) => void;
    reveal: (id: string) => void;
    label: (id: string) => string | undefined;
    pageDraftKey: string;
    threadDraftKey: (id: string) => string;
    getDraftBody: (key: string) => string;
    isDraftKept: (key: string) => boolean;
    resumeDraft: (key: string) => void;
    setDraft: (key: string, text: string) => void;
    clearDraft: (key: string) => void;
    orphanedDrafts: { key: string; text: string; label: string }[];
    moveOrphanToPage: (key: string) => boolean;
    writing: boolean;
    follow?: ReaderFollowState | null;
    setFollowStopped?: (stopped: boolean) => Promise<void>;
    focusKey?: string;
    clearFocus: () => void;
  }>('pages-panel');
  let closed = $state(false);
  let pageDraft = $state<string | undefined>(untrack(() => {
    const stored = review.getDraftBody(review.pageDraftKey);
    return stored ? stored : undefined;
  }));
  let pageSerial = $state(0);
  function moveOrphan(key: string) {
    if (review.moveOrphanToPage(key)) {
      closed = false;
      pageDraft = review.getDraftBody(review.pageDraftKey);
      pageSerial++;
    }
  }
  $effect(() => {
    if (!review.canWrite || (!props.open && !pageDraft)) pageDraft = undefined;
  });
  $effect(() => {
    if (pageDraft !== undefined || !review.canWrite) return;
    const stored = review.getDraftBody(review.pageDraftKey);
    if (stored) pageDraft = stored;
  });
  $effect(() => {
    const key = review.focusKey;
    if (!key || !props.open || !review.canWrite) return;
    const frame = requestAnimationFrame(() => {
      const at = document.activeElement;
      if (!at || at === document.body || panel?.contains(at))
        panel?.querySelector<HTMLElement>(`[data-draft-key="${CSS.escape(key)}"] textarea`)?.focus({ preventScroll: true });
      review.clearFocus();
    });
    return () => cancelAnimationFrame(frame);
  });
  let panel = $state<HTMLElement>();
  const follow = $derived(followView(review.follow ?? null, $locale));
  const followIcons = { agent: Bot, clock: Clock, pause: Pause, off: CircleDashed };
  const agentLabel = $derived($translate('Agent', 'Agent'));
  let followBusy = $state(false);
  let followError = $state(false);
  let menuOpen = $state(false);
  let trigger = $state<HTMLElement | null>(null);
  async function followAction(kind: FollowActionKind) {
    if (!review.setFollowStopped || followBusy) return;
    followBusy = true;
    followError = false;
    try { await review.setFollowStopped(kind === 'stop'); }
    catch { followError = true; }
    finally { followBusy = false; }
  }
  async function toggleMenu(event: MouseEvent) {
    trigger = event.currentTarget as HTMLElement;
    menuOpen = !menuOpen;
    if (menuOpen) {
      await tick();
      const pop = trigger?.closest('aside')?.querySelector('.follow-menu');
      (pop?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? pop?.querySelector<HTMLElement>('[role="menu"]'))?.focus({ preventScroll: true });
    }
  }
  function menuKeydown(event: KeyboardEvent) {
    if (!menuOpen || (event.key !== 'Escape' && event.key !== 'Tab')) return;
    if (event.key === 'Escape') event.preventDefault();
    menuOpen = false;
    trigger?.focus({ preventScroll: true });
  }
  async function selectFollow(value: string) {
    menuOpen = false;
    trigger?.focus({ preventScroll: true });
    await followAction(value as FollowActionKind);
  }
  const pageTarget = (row: ReviewThread) => row.anchor?.t === 'element' && row.anchor.sel === ':scope' &&
    !row.anchor.aid && !review.label(row.threadId);
  const missing = $derived(new Set(props.orphaned?.filter(row => !pageTarget(row)).map(row => row.threadId)));
  const rows = $derived([...props.threads, ...(props.orphaned ?? [])]);
  const active = $derived(rows.find(row => row.threadId === props.activeThreadId));
  const hasKeptReply = (row: ReviewThread) =>
    row.state !== 'closed' && review.isDraftKept(review.threadDraftKey(row.threadId));
  const keptThread = $derived(active && hasKeptReply(active) ? active : rows.find(hasKeptReply));
  const keptKey = $derived(keptThread ? review.threadDraftKey(keptThread.threadId) :
    review.isDraftKept(review.pageDraftKey) ? review.pageDraftKey : undefined);
  async function openKeptDraft(key: string) {
    if (keptThread?.threadId !== active?.threadId) select(keptThread);
    if (key === review.pageDraftKey) closed = false;
    await tick();
    const field = panel?.querySelector<HTMLTextAreaElement>(`[data-draft-key="${CSS.escape(key)}"] textarea`);
    field?.focus();
    if (field === document.activeElement) review.resumeDraft(key);
  }
  const tabs = $derived([false,true].map(done => ({
    value:String(done), content:'',
    label:(done ? $translate('Résolus','Resolved') : $translate('Ouverts','Open')) +
      ' (' + rows.filter(row => (row.state === 'closed') === done).length + ')',
  })));
  const pageLabel = $derived(review.pageLabel);
  $effect(() => {
    if (!props.open || active || !review.canWrite) return;
    return review.registerPage(async () => {
      closed = false;
      pageDraft ??= '';
      await tick();
      panel?.querySelector<HTMLTextAreaElement>('.review-entry textarea')?.focus();
    });
  });
  const place = (row: ReviewThread) => pageTarget(row) ? pageLabel :
    review.label(row.threadId) || props.formatAnchorLabel?.(row.anchor) || $translate('Page','Page');
  function select(row?: ReviewThread) {
    review.hover();
    props.onSelect?.(row?.threadId ?? null);
    if (row) review.reveal(row.threadId);
  }
  function escape(event: KeyboardEvent) {
    if (review.writing || !panel?.contains(event.target as Node) || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (active) select();
    else props.onClose?.();
  }
  $effect(() => {
    if (active) closed = active.state === 'closed';
  });
  $effect(() => {
    const id = props.activeThreadId;
    if (!props.open) return;
    void tick().then(() => {
      if (document.activeElement?.closest?.('input, textarea, select, [contenteditable], [role=dialog]')) return;
      panel?.querySelector<HTMLElement>(id ? '.bar button' : '[aria-selected=true]')?.focus({ preventScroll:true });
    });
    return () => review.hover();
  });
</script>

<svelte:window onkeydown={escape}/>
{#if props.open}
  <aside bind:this={panel} class="st-review-panel" aria-label={props.labels?.panelTitle} tabindex="-1">
    <header>
      <h2>{active ? $translate('Fil nº ','Thread ')+review.number(active.threadId) : props.labels?.panelTitle}</h2>
      <div class="head-actions">
        {#if follow}
          {@const FollowIcon = followIcons[follow.icon]}
          <Tooltip content={follow.state} placement="bottom" class={menuOpen ? 'follow-tip-hidden' : ''}>
            <IconButton size="sm" disabled={review.writing} aria-label={`${agentLabel} : ${follow.status}`}
              aria-haspopup="menu" aria-expanded={menuOpen} onclick={toggleMenu} onkeydown={menuKeydown}>
              <FollowIcon size={17} aria-hidden="true"/>
            </IconButton>
          </Tooltip>
        {/if}
        <IconButton size="sm" disabled={review.writing} aria-label={props.labels?.panelClose ?? $translate('Fermer','Close')} onclick={props.onClose}><X size={17}/></IconButton>
      </div>
    </header>
    {#if follow && menuOpen}
      <MenuPopover bind:open={menuOpen} {trigger} placement="bottom-end" label={agentLabel} class="follow-menu" closeOnEscape={false} onkeydown={menuKeydown}>
        <p class="follow-status">{follow.status}</p>
        {#if follow.hint}<p class="follow-hint">{follow.hint}</p>{/if}
        {#if follow.action}
          <Menu label={agentLabel} tabindex={-1} dense onselect={selectFollow} items={[
            { value: follow.action.kind, label: follow.action.label,
              icon: follow.action.kind === 'stop' ? Pause : Play, disabled: review.writing || followBusy },
          ]} />
        {/if}
      </MenuPopover>
    {/if}
    {#if followError}
      <p class="follow-note" role="alert">{followActionFailed[$locale]}</p>
    {/if}
    {#if review.canWrite && keptKey}
      {@const key = keptKey}
      <DraftKept draftKey={key} open={() => openKeptDraft(key)} disabled={review.writing}/>
    {/if}
    {#if active}
      {#key active.threadId}
        <ReviewThreadView thread={active} {props} number={review.number(active.threadId)}
          orphan={missing.has(active.threadId)} place={place(active)} back={() => select()} reveal={() => review.reveal(active.threadId)}/>
      {/key}
    {:else}
      <div class="tabs">
        <Tabs label={props.labels?.panelFilterGroup} items={tabs} controlled activeValue={String(closed)}
          onchange={v => { if (!review.writing) closed = v === 'true'; }}/>
      </div>
      <div class="scroll">
        {#each rows.filter(row => (row.state === 'closed') === closed) as row (row.threadId)}
          {@const first = row.comments[0]}
          {@const replies = row.comments.length - 1}
          {@const originRow = commentOrigin?.(first.id)}
          <button class="summary" onclick={() => select(row)}
            onmouseenter={() => review.hover(row.threadId)} onmouseleave={() => review.hover()}
            onfocus={() => review.hover(row.threadId)} onblur={() => review.hover()}>
            <span class="number">{review.number(row.threadId)}</span>
            <div class="details">
              <Byline message={first} mine={first.author.id === props.currentUser.actorId} hideEdited={!!originRow?.approval}/>
              <Origin row={originRow} actorId={props.currentUser.actorId} brief/>
              {#if missing.has(row.threadId)}<span>{$translate('Repère à revoir','Anchor needs review')}</span>{/if}
              <div class="quote">{place(row)}</div>
              <div class="excerpt">{first.body}</div>
              {#if replies}
                <span class="answers"><MessageSquare size={12}/> {replies}
                  {replies === 1 ? $translate('réponse','reply') : $translate('réponses','replies')}</span>
              {/if}
            </div>
          </button>
        {:else}
          <p>{closed ? $translate('Aucun fil résolu.','No resolved threads.') : $translate('Aucun fil ouvert.','No open threads.')}</p>
        {/each}
      </div>
      {#each review.orphanedDrafts as orphanDraft (orphanDraft.key)}
        <div class="review-orphan" role="status">
          <p>{$translate('Ton brouillon est conservé : « ' + orphanDraft.label + ' ».',
            'Your draft is kept: “' + orphanDraft.label + '”.')}</p>
          <p class="orphan-text">{orphanDraft.text}</p>
          {#if review.getDraftBody(review.pageDraftKey)}
            <p>{$translate('Le brouillon de la page entière est conservé tel quel.','The whole-page draft is kept as it is.')}</p>
          {:else}
            <Button size="sm" variant="secondary" onclick={() => moveOrphan(orphanDraft.key)}>{$translate('Porter sur la page entière','Move to the whole page')}</Button>
          {/if}
        </div>
      {/each}
      {#if review.canWrite && (review.pageOnly || pageDraft !== undefined) && !closed}
        <div class="review-entry" data-draft-key={review.pageDraftKey}>
          {#key pageSerial}
            <CommentComposer author={props.currentUser} layout="reply" labels={props.labels} autofocus={false}
              initialBody={untrack(() => review.getDraftBody(review.pageDraftKey))} clearOnSubmit onDraftChange={body => { pageDraft = body; review.setDraft(review.pageDraftKey, body); }}
              trapFocus={false} label={pageLabel} submitLabel={$translate('Publier','Post')} onSubmit={review.submitPage}/>
          {/key}
          <span>{pageLabel}</span>
        </div>
      {/if}
    {/if}
  </aside>
{/if}

<style>
  aside {display:flex; flex-direction:column; height:100%; font-size:12px; border-left:1px solid var(--line);
    color:var(--st-semantic-text-primary); background:var(--st-semantic-surface-raised)}
  header {display:flex; align-items:center; justify-content:space-between; padding:5px 10px 5px 14px; min-height:42px}
  h2 {font:600 14px/1.3 var(--st-font-display)}
  .head-actions {display:flex; align-items:center; gap:4px}
  .follow-status, .follow-hint {margin:0; padding:10px 12px; font-size:14px; color:var(--muted); white-space:normal; overflow-wrap:anywhere}
  .follow-status + .follow-hint {padding-top:0; font-size:13px}
  :global(.follow-tip-hidden .st-tooltip__content) {visibility:hidden}
  .follow-note {padding:0 14px 8px; color:var(--muted); text-align:center; overflow-wrap:anywhere}
  button.summary {font-family:inherit}
  .tabs {display:flex; align-items:center; justify-content:space-between; padding-inline:10px;
    --st-component-tabs-tabPaddingBlock:10px; --st-component-tabs-tabPaddingInline:5px; --st-spacing-4:0px}
  .scroll {flex:1; min-height:0; overflow:auto; overscroll-behavior:contain}
  @media(max-width:47.999rem){
    aside > .review-entry :global(textarea.st-review-composer__textarea) {min-height:44px}
  }
  button.summary {background:none; display:flex; width:100%; text-align:left; gap:10px; font-size:12px; line-height:1.5;
    color:inherit; border:0; padding:14px; align-items:flex-start; border-bottom:1px solid var(--line); cursor:pointer}
  button.summary:hover {background:var(--st-semantic-surface-subtle)}
  .details {display:grid; min-width:0; gap:6px}
  .quote {max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--muted); font-size:11px}
  .excerpt {display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:3; line-clamp:3; overflow:hidden; overflow-wrap:anywhere}
  .answers {display:flex; align-items:center; gap:7px; font-size:11px; font-weight:600; color:var(--ink)}
  .review-orphan {border-top:1px solid var(--line); padding:10px 14px; display:grid; gap:8px}
  .review-orphan p {padding:0}
  .orphan-text {white-space:pre-wrap; overflow-wrap:anywhere}
  p {padding:12px}
  @media(max-width:47.999rem){aside {border:0; border-top:1px solid var(--line); padding-bottom:env(safe-area-inset-bottom)}}
</style>
