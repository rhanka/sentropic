<script lang="ts">
  import { tick, setContext, type Snippet } from 'svelte';
  import { decodeAnchor, encodeAnchor, groupCommentsIntoThreads, tryEncodeAnchor, type CollaborationActor } from '@sentropic/design-system-review-core';
  import type { CommentLayerFrameSource } from '@sentropic/design-system-svelte';
  import type { ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import type { ReaderRow, ReaderPost } from '../reader-comments.ts';
  import { locale, translate } from '../locale.ts';
  import { selectionPort, type Box, type Item, type Pick, type SelectionPort, type Tool } from './port.ts';
  import { geometrySource, locate, tableIndex } from './geometry.ts';
  import { describe, hoverLabel } from './labels.ts';
  import Toolbar from './Toolbar.svelte';
  import Overlay from './Overlay.svelte';
  import Draft from './Draft.svelte';
  import { submitTouch } from './submit-touch.ts';
  import { pageDraftKey, placeDraftKey, threadDraftKey, type DraftStore, type OrphanDraft, type ParkedDraft } from './drafts.ts';

  // `drafts`, `parked`, `orphan` and `focusKey` belong to the Reader: this
  // component is unmounted by every republication, the Reader is not.
  let { frame, origin, source, comments, author, canWrite, pageOnly, onReady, pageId, post, children, panelOpen, drafts, parked = $bindable(), orphan = $bindable(), focusKey = $bindable(), writing, activeId = $bindable(), closePanel, rememberPin, startLegacyCapture }: {
    onReady: () => void;
    pageOnly: boolean;
    rememberPin: (pin: HTMLElement) => void;
    frame?: HTMLIFrameElement; origin: string; source: CommentLayerFrameSource | null;
    comments: ReaderRow[]; author: CollaborationActor; canWrite: boolean;
    pageId: string; post: (payload: ReaderPost) => Promise<void>; panelOpen: boolean;
    drafts: DraftStore; parked?: ParkedDraft; orphan?: OrphanDraft; focusKey?: string; writing: number;
    activeId: string | null;
    closePanel: () => void; startLegacyCapture: () => void;
    children: Snippet<[CommentLayerFrameSource | null, Snippet]>;
  } = $props();
  let port = $state.raw<SelectionPort>();
  let tool = $state<Tool>();
  let pick = $state.raw<Pick>();
  let editor = $state<ReturnType<typeof Draft>>();
  let hover = $state.raw<Item>();
  let items = $state.raw<Item[]>([]);
  let pending = $state(true);
  let invalid = $state(false);
  let limited = $state(false);
  let openPage = $state<() => void>();
  let draftVersion = $state(0);
  let pickKey = $state('');
  let pickSerial = $state(0);
  const orphaned = $derived.by(() => {
    void draftVersion;
    if (!orphan || orphan.actorId !== author.actorId) return undefined;
    const text = drafts.body(orphan.key);
    return text ? { ...orphan, text } : undefined;
  });
  function stashPick() {
    if (pick && drafts.has(pickKey)) {
      parked = { key: pickKey, anchor: pick.anchor, box: pick.box, choices: pick.choices, keys: pick.keys,
        label: describe(pick.anchor, $translate).slice(0, 140), actorId: author.actorId };
    }
  }
  const pageLabel = $derived($translate('Page entière','Whole page'));
  const anchors = $derived.by(() => {
    const map = new Map<string, ReviewAnchor>();
    for (const row of comments) {
      if (row.reviewAnchor) map.set(row.threadId,row.reviewAnchor);
    }
    return map;
  });
  const threads = $derived(groupCommentsIntoThreads(comments));
  const attached = $derived(threads.filter(row => row.anchor?.t === 'element' && row.sectionKey));
  function wholePage(handle: number) {
    const row = attached[handle];
    const anchor = row?.anchor;
    return anchor?.t === 'element' && anchor.sel === ':scope' &&
      !anchor.aid && !anchors.has(row.threadId);
  }
  // Filter the very first watch, including when the companion never answers.
  // The block agent can resolve a fallback key before a selection is verified.
  const geometry = $derived.by(() => {
    if (!source || !frame) return;
    return geometrySource(source,{
      reveal:(index,fraction)=>port?.reveal(index,fraction),
      revealPage:()=>port?.revealPage(),
    },frame,handle => {
      const row = attached[handle];
      const anchor = row && anchors.get(row.threadId);
      if (wholePage(handle)) return 'page';
      return source.getPhase() === 'bound' ? anchor : undefined;
    });
  });
  const enhanced = $derived(geometry?.source);
  let hoveredId = $state<string>();
  const selectedId = $derived(hoveredId ?? (panelOpen ? activeId : null));
  const active = $derived(selectedId ? anchors.get(selectedId) : undefined);
  const watching = $derived(!!tool || anchors.size > 0);
  const draftItems = $derived(pick?.near && !locate(items,pick.anchor) ? pick.near : items);
  setContext('pages-panel', {
    get pageLabel() { return pageLabel; },
    registerPage: (open: () => void) => {
      openPage = open;
      return () => { openPage = undefined; };
    },
    get pageOnly() { return pageOnly; },
    get canWrite() { return canWrite; },
    submitPage: async (body: string) => {
      if (!canWrite || !source) throw new Error('Disconnected');
      // The element codec resolves :scope without an aid to the publication root.
      const sectionKey = encodeAnchor({ t:'element', sel:':scope', v:source.release });
      await post({ body, sectionKey, target:{ kind:'artifact', id:pageId } });
      drafts.clear(pageDraftKey(pageId, author.actorId));
      draftVersion++;
    },
    get pageDraftKey() { return pageDraftKey(pageId, author.actorId); },
    threadDraftKey: (threadId: string) => threadDraftKey(pageId, author.actorId, threadId),
    getDraftBody: (key: string) => { void draftVersion; return drafts.body(key); },
    setDraft: (key: string, text: string) => { drafts.save(key, text); draftVersion++; },
    clearDraft: (key: string) => { drafts.clear(key); draftVersion++; },
    get orphanedDraft() { return orphaned; },
    moveOrphanToPage: () => {
      if (!orphan || orphan.actorId !== author.actorId) return false;
      const text = drafts.body(orphan.key);
      const pageKey = pageDraftKey(pageId, author.actorId);
      if (!text) { orphan = undefined; return false; }
      if (drafts.has(pageKey)) return false;
      drafts.save(pageKey, text);
      drafts.clear(orphan.key);
      orphan = undefined;
      draftVersion++;
      return true;
    },
    get writing() { return writing > 0; },
    get focusKey() { return focusKey; },
    clearFocus: () => { focusKey = undefined; },
    rememberPin: (pin: HTMLElement) => rememberPin(pin),
    label: (id: string) => {
      const anchor = anchors.get(id);
      return anchor && describe(anchor,$translate).slice(0,140);
    },
    number: (id: string) => threads.findIndex(row => row.threadId === id) + 1,
    hover: (id?: string) => { hoveredId = id; hover = undefined; },
    highlight: (id: string) => !pick && !active && id === selectedId,
    pin: (box: Box, id: string, size: { width: number; height: number }) => {
      const path = anchors.get(id)?.elements[0].table?.path;
      const target = path && items[tableIndex(items,path)];
      const edge = target ? target.box.left + target.box.width : box.left + box.width;
      return {
        left: Math.max(0, Math.min(size.width - 38, edge + 8)),
        top: Math.max(0, Math.min(size.height - 34, box.top + Math.min(12, box.height / 2 - 16))),
        width: 32, placement: 'outside',
      };
    },
    reveal: (id: string) => {
      const handle = attached.findIndex(row => row.threadId === id);
      if (handle >= 0 && (handle < 128 || (enhanced && (anchors.has(id) || wholePage(handle))))) {
        (enhanced ?? source)?.reveal(handle);
      }
    },
  });
  setContext("pages-review", (key?: string) => {
    const anchor = key ? anchors.get(key) : undefined;
    return anchor ? {anchor, limited, missing: !!port && !pending && !limited && !locate(items,anchor)} : undefined;
  });
  $effect(() => {
    if (pageOnly && !port) geometry?.update([],false);
  });
  $effect(() => {
    const base = source, node = frame, layer = geometry;
    if (!base || !node || !layer || base.getPhase() !== 'bound') return;
    const leave = () => { hover = undefined; };
    node.addEventListener('pointerleave',leave);
    const connection = selectionPort(node,origin,base.release,message => {
      if (base.getPhase() !== 'bound') return;
      if (message.type === 'ready') {
        port = connection;
        onReady();
      } else if (message.type === 'pending') {
        pending = true;
        items = [];
        layer.update(items,true);
      } else if (message.type === 'view') {
        pending = false;
        items = message.items;
        limited = message.limited;
        if (limited) hover = undefined;
        layer.update(items,limited);
      } else if (canWrite && tool) {
        if (pick && message.type !== 'pick') return;
        // A failed gesture says nothing about the index or existing pins.
        if (message.type === 'invalid' || message.type === 'limited') {
          hover = undefined;
          invalid = true;
          return;
        }
        if (message.type === 'cancel') { if (!writing) closePanel(); }
        if (message.type === 'hover' && !selectedId) hover = { ...message.item, box: message.box };
        if (message.type === 'pick' && !writing) {
          invalid = false;
          hover = undefined;
          activeId = null;
          pick = message;
          pickKey = placeDraftKey(pageId, author.actorId, message.anchor);
          pickSerial++;
          if (orphan?.key === pickKey) orphan = undefined;
        }
      }
    });
    return () => {
      node.removeEventListener('pointerleave',leave);
      connection.close();
      port = tool = hover = undefined;
      items = [];
      pending = true;
      limited = false;
    };
  });
  $effect(() => {
    // A parked block is asked for too: on a page over 96 blocks the frame
    // reports only asked-for blocks, so without this its draft would be
    // declared gone while it is still on screen.
    port?.watch(watching || !!parked, [...anchors.values(), ...(parked ? [parked.anchor] : [])].flatMap(anchor =>
      anchor.elements.map(ref=>({...ref,block:anchor.kind==='block'}))));
  });
  $effect(() => {
    if (!canWrite || !panelOpen || (pick && source && pick.anchor.context.version !== source.release)) {
      stashPick();
      if (tool) port?.stop();
      tool = pick = hover = undefined;
    } else if (port && !pick && !tool) {
      tool = 'block';
      invalid = false;
      port.arm(tool,$locale);
    }
  });
  $effect(() => {
    const saved = parked;
    // `!canWrite` first: the frame can be ready before the comment rights
    // arrive, and reopening then would loop with the effect above.
    if (!saved || pick || !panelOpen || !canWrite) return;
    const release = source?.release;
    if (!release) return;
    if (saved.actorId !== author.actorId) { parked = undefined; return; }
    if (source.getPhase() === 'closed') {
      parked = undefined;
      orphan = { key: saved.key, label: saved.label, actorId: saved.actorId };
      return;
    }
    if (!port || source.getPhase() !== 'bound' || pending) return;
    const anchor = { ...saved.anchor, context: { ...saved.anchor.context, version: release,
      width: frame?.clientWidth || saved.anchor.context.width, height: frame?.clientHeight || saved.anchor.context.height } };
    const fail = () => { parked = undefined; orphan = { key: saved.key, label: saved.label, actorId: saved.actorId }; };
    if (!locate(items, anchor)) return fail();
    const keys: string[] = [];
    for (const key of saved.keys) {
      const decoded = decodeAnchor(key);
      if (decoded?.t !== 'element') return fail();
      const encoded = tryEncodeAnchor({ t: 'element', sel: decoded.sel, aid: decoded.aid, v: release });
      if (!encoded.ok) return fail();
      keys.push(encoded.sectionKey);
    }
    parked = undefined;
    orphan = undefined;
    pick = { anchor, box: saved.box, choices: saved.choices, keys };
    pickKey = saved.key;
    pickSerial++;
    if (focusKey === saved.key) focusKey = undefined;
  });
  export function drafting() { return !!pick; }
  export function stash() { stashPick(); }
  export function retained(node: HTMLIFrameElement) { return port?.retained(node); }
  function change(next: Tool) {
    if (!canWrite || pick || writing) return;
    hover = undefined;
    invalid = false;
    activeId = null;
    tool = next;
    port?.arm(next,$locale);
    frame?.focus();
  }
  function close() {
    // No stash here: parking a block would reopen this dialog at once. The
    // text stays in the store and returns when the block is tapped again.
    // A drawing is hard to remake exactly, so offer its text in the panel.
    if (pick && pick.anchor.kind !== 'block' && drafts.has(pickKey))
      orphan = { key: pickKey, label: describe(pick.anchor, $translate).slice(0, 140), actorId: author.actorId };
    port?.stop();
    tool = pick = hover = undefined;
    void tick().then(() => frame?.focus());
  }
  function keydown(event: KeyboardEvent) {
    if (!tool || event.defaultPrevented || (!pick && (event.target as Element)?.closest?.('.st-review-panel'))) return;
    if (event.key === 'Escape') { event.preventDefault(); if (editor) editor.back(); else if (!writing) closePanel(); }
    if (pick && event.altKey && ['ArrowUp','ArrowDown'].includes(event.key)) {
      event.preventDefault();
      editor?.step(event.key === 'ArrowUp' ? 1 : -1);
    }
  }
  async function submit(body: string) {
    if (!canWrite || !pick || pick.anchor.context.version !== source?.release) throw new Error('Disconnected');
    port?.stop();
    const draft = pick;
    const [selected] = draft.anchor.elements;
    const index = draft.choices.findIndex(ref => ref.role === selected.role && ref.path === selected.path);
    const sectionKey = draft.keys[Math.max(0,index)];
    await post({body,sectionKey,target:{kind:'artifact',id:pageId},reviewAnchor:draft.anchor});
    drafts.clear(pickKey);
    draftVersion++;
    if (draft === pick) close();
  }
</script>

<svelte:window onkeydown={keydown}/>
{#snippet overlay()}
  {#if port}
    <Overlay items={draftItems} hover={selectedId ? undefined : hover} {pick} {active} widen={() => editor?.step(1)}/>
  {/if}
{/snippet}
<!-- Reserve the pin gutter before measuring the very first selection too. -->
<div class="reader-review" use:submitTouch class:marked={threads.length > 0 || !!tool} class:choosing={!!pick}
  class:writable={canWrite} data-anchor-survey={anchors.size ? pending ? 'pending' : 'settled' : undefined}>
  {#if pageOnly && panelOpen}
    <Toolbar tool={undefined} loading={source?.getPhase() === 'idle'} {change} invalid={false} limited={false} drafting={false}/>
  {:else if tool}
    <Toolbar {tool} {change} {invalid} {limited} drafting={!!pick} {pageLabel}
      onPage={openPage && (() => { invalid = false; openPage?.(); })}/>
    <span class="review-announcement" role="status">{hover ? hoverLabel(hover,$translate) : ''}</span>
  {:else if panelOpen && canWrite && !port}
    <div class="review-tools">
      <button onclick={startLegacyCapture}>{$translate('Bloc','Block')}</button>
    </div>
  {/if}
  {@render children(enhanced ?? source,overlay)}
  {#if pick && canWrite}
    {#key pickSerial}
      <Draft bind:this={editor} bind:pick items={draftItems} {author} {submit} {close} lock={() => port?.stop()}
        draftKey={pickKey} initialBody={drafts.body(pickKey)}
        onDraftChange={(text) => { drafts.save(pickKey, text); draftVersion++; }}/>
    {/key}
  {/if}
</div>
