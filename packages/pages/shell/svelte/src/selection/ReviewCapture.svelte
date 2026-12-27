<script lang="ts">
  import { tick, setContext, type Snippet } from 'svelte';
  import { encodeAnchor, type CollaborationActor } from '@sentropic/design-system-review-core';
  import type { CommentLayerFrameSource } from '@sentropic/design-system-svelte';
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import type { ReaderRow, ReaderPost } from '../reader-comments.ts';
  import { locale } from '../locale.ts';
  import { selectionPort, type Item, type Pick, type SelectionPort, type Tool } from './port.ts';
  import { geometrySource, locate } from './geometry.ts';
  import Toolbar from './Toolbar.svelte';
  import Overlay from './Overlay.svelte';
  import Draft from './Draft.svelte';

  let { frame, origin, source, comments, author, canWrite, pageId, post, children, panelOpen, activeId }: {
    frame?: HTMLIFrameElement; origin: string; source: CommentLayerFrameSource | null;
    comments: ReaderRow[]; author: CollaborationActor; canWrite: boolean;
    pageId: string; post: (payload: ReaderPost) => Promise<void>; panelOpen: boolean; activeId: string | null;
    children: Snippet<[CommentLayerFrameSource | null, Snippet]>;
  } = $props();
  let port = $state.raw<SelectionPort>();
  let enhanced = $state.raw<CommentLayerFrameSource>();
  let tool = $state<Tool>();
  let pick = $state.raw<Pick>();
  let hover = $state.raw<Item>();
  let items = $state.raw<Item[]>([]);
  let invalid = $state(false);
  let key = '';
  const anchors = $derived.by(() => {
    const map = new Map<string, ReviewAnchor>();
    for (const row of comments) {
      if (row.reviewAnchor && row.target.sectionKey) map.set(row.target.sectionKey,row.reviewAnchor);
    }
    return map;
  });
  const active = $derived(panelOpen ? comments.find(row => row.threadId === activeId)?.reviewAnchor : undefined);
  setContext("pages-review", (key?: string) => {
    const anchor = key ? anchors.get(key) : undefined;
    return anchor ? {anchor, missing: !!port && !locate(items,anchor)} : undefined;
  });
  $effect(() => {
    const base = source, node = frame;
    if (!base || !node) return;
    const connection = selectionPort(node,origin,base.release,message => {
      if (base.getPhase() !== 'bound') return;
      if (message.type === 'ready') {
        port = connection;
        enhanced = geometry.source;
      } else if (message.type === 'view') {
        items = message.items;
        geometry.update(items);
      } else if (canWrite && tool) {
        invalid = message.type === 'invalid';
        if (message.type === 'cancel') close();
        if (message.type === 'hover') hover = { ...message.item, box: message.box };
        if (message.type === 'pick') {
          hover = undefined;
          key = encodeAnchor({t:'element',v:base.release,aid:'pages-'+crypto.randomUUID(),sel:':scope'});
          pick = message;
        }
      }
    });
    const geometry = geometrySource(base,connection,node,() => anchors);
    return () => {
      connection.close();
      port = enhanced = tool = pick = hover = undefined;
      items = [];
    };
  });
  $effect(() => { port?.watch(!!tool || anchors.size > 0); });
  $effect(() => { if (tool && (panelOpen || !canWrite)) close(); });
  export function drafting() { return !!pick; }
  export function begin() {
    if (!port) return false;
    change('block');
    return true;
  }
  function change(next: Tool) {
    if (!canWrite || pick) return;
    hover = undefined;
    invalid = false;
    tool = next;
    port?.arm(next,$locale);
    frame?.focus();
  }
  function close() {
    port?.stop();
    tool = pick = hover = undefined;
    void tick().then(() => document.querySelector<HTMLButtonElement>('.site-bar button[aria-label^="Comment"]')?.focus());
  }
  function keydown(event: KeyboardEvent) {
    if (!tool || event.defaultPrevented) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (pick && event.altKey && ['ArrowUp','ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.review-draft nav button'));
      const index = buttons.findIndex(button => button.ariaPressed === 'true');
      buttons[index + (event.key === 'ArrowUp' ? 1 : -1)]?.click();
    }
  }
  async function submit(body: string) {
    if (!canWrite || !pick || !source || source.getPhase() !== 'bound') throw new Error('Disconnected');
    const draft = pick;
    await post({body,sectionKey:key,target:{kind:'artifact',id:pageId},reviewAnchor:draft.anchor});
    if (draft === pick) close();
  }
</script>

<svelte:window onkeydown={keydown}/>
{#snippet overlay()}
  {#if port}
    <Overlay {items} {hover} {pick} {active} anchors={[...anchors.values()]}/>
  {/if}
{/snippet}
<div class="reader-review" class:projected={!!active} class:choosing={!!tool}>
  {#if tool}
    <Toolbar {tool} {change} {close} {invalid} drafting={!!pick}/>
  {/if}
  {@render children(enhanced ?? source,overlay)}
  {#if pick && canWrite}
    <Draft bind:pick {items} {author} {submit} {close}/>
  {/if}
</div>
