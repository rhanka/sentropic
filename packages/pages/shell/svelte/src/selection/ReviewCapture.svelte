<script lang="ts">
  import { tick, setContext, type Snippet } from 'svelte';
  import { decodeAnchor, encodeAnchor, groupCommentsIntoThreads, tryEncodeAnchor, type CollaborationActor } from '@sentropic/design-system-review-core';
  import type { CommentLayerFrameSource } from '@sentropic/design-system-svelte';
  import type { ElementRef, ReviewAnchor } from '../../../../core/src/review/anchor.ts';
  import { resolveItem } from './blocks.js';
  import { createRetryKey, type ReaderRow, type ReaderPost } from '../reader-comments.ts';
  import { locale, translate } from '../locale.ts';
  import type { ReaderFollowState } from '../reader-follow.ts';
  import { commentOriginContext, type CommentOriginView } from '../comment-labels.ts';
  import { selectionPort, type Box, type Item, type Pick, type SelectionPort, type Tool } from './port.ts';
  import { geometrySource, locate, refreshedNear, tableIndex } from './geometry.ts';
  import { describe, hoverLabel } from './labels.ts';
  import Toolbar from './Toolbar.svelte';
  import Overlay from './Overlay.svelte';
  import Draft from './Draft.svelte';
  import { submitTouch } from './submit-touch.ts';
  import { pageDraftKey, placeDraftKey, threadDraftKey, type DraftStore, type OrphanDraft, type ParkedDraft } from './drafts.ts';

  // `drafts`, `parked`, `orphans` and `focusKey` belong to the Reader: this
  // component is unmounted by every republication, the Reader is not.
  let { frame, origin, source, comments, author, canWrite, pageOnly, onReady, pageId, post, children, panelOpen, drafts, keptDraftVersion, retries, parked = $bindable(), orphans = $bindable([] as OrphanDraft[]), focusKey = $bindable(), writing, activeId = $bindable(), closePanel, rememberPin, startLegacyCapture, follow, setFollowStopped }: {
    onReady: () => void;
    pageOnly: boolean;
    rememberPin: (pin: HTMLElement) => void;
    frame?: HTMLIFrameElement; origin: string; source: CommentLayerFrameSource | null;
    comments: ReaderRow[]; author: CollaborationActor; canWrite: boolean;
    pageId: string; post: (payload: ReaderPost) => Promise<void>; panelOpen: boolean;
    drafts: DraftStore; keptDraftVersion: number; retries: Map<string, object>; parked?: ParkedDraft; orphans?: OrphanDraft[]; focusKey?: string; writing: number;
    activeId: string | null;
    follow: ReaderFollowState | null;
    setFollowStopped: (stopped: boolean) => Promise<void>;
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
  let offerForKey = '';
  let offerAt = 0;
  function isDraftKept(key: string) {
    void keptDraftVersion;
    void draftVersion;
    return drafts.isKept(key);
  }
  function resumeDraft(key: string) {
    if (drafts.resume(key)) draftVersion++;
  }
  const orphanedDrafts = $derived.by(() => {
    void draftVersion;
    return orphans.filter(entry => entry.actorId === author.actorId)
      .map(entry => ({ ...entry, text: drafts.body(entry.key) }))
      .filter(entry => entry.text);
  });
  function offerOrphan(draft: OrphanDraft) {
    orphans = [...orphans.filter(entry => entry.key !== draft.key), draft];
  }
  function dropOrphan(key: string) {
    if (orphans.some(entry => entry.key === key)) orphans = orphans.filter(entry => entry.key !== key);
  }
  function refOf(item: Item) {
    return { id: item.id, role: item.role, path: item.path, text: item.text,
      ...(item.table ? { table: item.table } : {}) };
  }
  function stashPick() {
    // A waiting text is offered in the panel before a second dialog takes
    // its single waiting slot, so neither text loses its way back.
    if (pick && drafts.has(pickKey)) {
      if (parked && parked.key !== pickKey && drafts.has(parked.key))
        offerOrphan({ key: parked.key, label: parked.label, actorId: parked.actorId });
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
  const commentsById = $derived(new Map(comments.map(row => [row.id, row])));
  setContext<CommentOriginView>(commentOriginContext, id => commentsById.get(id));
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
  // The editor keeps its gesture neighbours, but carried to the picked
  // element's current place once the frame tracks it (see refreshedNear).
  const draftItems = $derived.by(() => {
    if (!pick?.near) return items;
    return locate(pick.near,pick.anchor) ? refreshedNear(items,pick.near,pick.anchor) ?? items : items;
  });
  setContext('pages-panel', {
    get pageLabel() { return pageLabel; },
    registerPage: (open: () => void) => {
      openPage = open;
      return () => { openPage = undefined; };
    },
    get pageOnly() { return pageOnly; },
    get follow() { return follow; },
    setFollowStopped: (stopped: boolean) => setFollowStopped(stopped),
    get canWrite() { return canWrite; },
    submitPage: async (body: string) => {
      if (!canWrite || !source) throw new Error('Disconnected');
      // The element codec resolves :scope without an aid to the publication root.
      const sectionKey = encodeAnchor({ t:'element', sel:':scope', v:source.release });
      await post({ body, sectionKey, target:{ kind:'artifact', id:pageId }, draftKey: pageDraftKey(pageId, author.actorId) });
      drafts.clear(pageDraftKey(pageId, author.actorId));
      draftVersion++;
    },
    get pageDraftKey() { return pageDraftKey(pageId, author.actorId); },
    threadDraftKey: (threadId: string) => threadDraftKey(pageId, author.actorId, threadId),
    getDraftBody: (key: string) => { void draftVersion; return drafts.body(key); },
    isDraftKept,
    resumeDraft,
    setDraft: (key: string, text: string) => { drafts.save(key, text); draftVersion++; },
    clearDraft: (key: string) => { drafts.clear(key); draftVersion++; },
    get orphanedDrafts() { return orphanedDrafts; },
    moveOrphanToPage: (key: string) => {
      const entry = orphans.find(item => item.key === key);
      if (!entry || entry.actorId !== author.actorId) return false;
      const text = drafts.body(entry.key);
      const pageKey = pageDraftKey(pageId, author.actorId);
      if (!text) { dropOrphan(entry.key); return false; }
      if (drafts.has(pageKey)) return false;
      drafts.save(pageKey, text);
      const kept = retries.get(createRetryKey(entry.key));
      if (kept) { retries.set(createRetryKey(pageKey), kept); retries.delete(createRetryKey(entry.key)); }
      drafts.clear(entry.key);
      dropOrphan(entry.key);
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
      // Phones have no gutter. Without room beside the block, the pin marks its upper-right corner.
      if (edge + 8 > size.width - 38 && matchMedia('(max-width:47.999rem)').matches) return {
        left: Math.max(0, Math.min(size.width - 32, edge - 16)),
        top: Math.max(0, Math.min(size.height - 34, box.top - 16)),
        width: 32, placement: 'outside',
      };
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
        // Keep the last settled items, and their pins, until the next view:
        // a rebuild on the same document must not blank the page. Dropping
        // them is left to the effect cleanup on navigation, a release
        // change or losing the bound phase, and to a settled view that
        // no longer locates an anchor.
        pending = true;
        layer.update(items,true);
      } else if (message.type === 'view' && message.held) {
        // Fresh boxes for the previous tracked set while its replacement
        // is rebuilt, so retained pins follow a scroll or a resize. The
        // watch stays pending: nothing is missing yet, and no parked
        // draft is reopened on partial positions.
        items = message.items;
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
        // The port stops itself on Escape and on a text or drawing pick:
        // during a send the gesture is refused, so the tool must be re-armed
        // or its toolbar would stay active with taps doing nothing.
        if (!pick && writing && (message.type === 'cancel' || message.type === 'pick')) {
          connection.arm(tool, $locale);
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
          dropOrphan(pickKey);
          if (parked?.key === pickKey) { parked = undefined; offerForKey = ''; }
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
    // A parked, reopened or fresh block is asked for too: on a page over 96
    // blocks the frame reports only asked-for blocks, so without this its
    // draft would be declared gone (or lose its outline) while still on
    // screen. A fresh pick also needs it: tracked blocks are what the
    // frame refreshes on scroll, resize and viewport change, and without
    // its anchor the selection outline would stay at the gesture's place
    // while the page moves under it. The editor still lists the pick's
    // nearby blocks (draftItems), now carried along by refreshedNear.
    const asked = watching || !!parked || !!pick;
    port?.watch(asked, [...anchors.values(), ...(parked ? [parked.anchor] : []),
      ...(pick ? [pick.anchor] : [])].flatMap(anchor =>
      anchor.elements.map(ref=>({...ref,block:anchor.kind==='block'}))));
    // With the watch off the frame forgets its tracked blocks; forget the
    // positions here too, so a reopened panel cannot outline at stale places.
    if (!asked) items = [];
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
    if (source.getPhase() === 'closed' || (pageOnly && source.getPhase() === 'bound')) {
      parked = undefined;
      offerOrphan({ key: saved.key, label: saved.label, actorId: saved.actorId });
      return;
    }
    if (!port || source.getPhase() !== 'bound' || pending) {
      // A page that keeps changing restarts the survey forever and the
      // reader stays pending: offer the waiting text after a few seconds
      // instead of holding it hostage to a view that never settles.
      if (port && pending) {
        // The deadline survives effect re-runs from held views: only its
        // remainder is re-armed, never a fresh five seconds.
        if (offerForKey !== saved.key) {
          offerForKey = saved.key;
          offerAt = Date.now() + 5000;
        }
        const waiting = saved;
        const timer = setTimeout(() => {
          if (parked?.key === waiting.key) {
            parked = undefined;
            offerForKey = '';
            offerOrphan({ key: waiting.key, label: waiting.label, actorId: waiting.actorId });
          }
        }, Math.max(0, offerAt - Date.now()));
        return () => clearTimeout(timer);
      }
      return;
    }
    offerForKey = '';
    const anchor = { ...saved.anchor, context: { ...saved.anchor.context, version: release,
      width: frame?.clientWidth || saved.anchor.context.width, height: frame?.clientHeight || saved.anchor.context.height } };
    const fail = () => { parked = undefined; offerOrphan({ key: saved.key, label: saved.label, actorId: saved.actorId }); };
    const located = locate(items, anchor);
    if (!located) return fail();
    // Re-resolve every saved reference in the new snapshot: blocks added
    // above must not let the fallback key, a level choice or the anchor
    // itself keep naming the place the saved position used to occupy.
    const choices: ElementRef[] = [];
    const choiceItems: (Item | undefined)[] = [];
    for (const choice of saved.choices) {
      const item = resolveItem({ items }, choice);
      choiceItems.push(item);
      choices.push(item ? refOf(item) : choice);
    }
    const elements = anchor.elements.map(element => {
      const item = resolveItem({ items }, element);
      return item ? { ...refOf(item), points: element.points, share: element.share,
        ...(element.excluded ? { excluded: true } : {}) } : element;
    });
    const keys: string[] = [];
    for (const [index, key] of saved.keys.entries()) {
      const decoded = decodeAnchor(key);
      if (decoded?.t !== 'element') return fail();
      if (decoded.aid) {
        const encoded = tryEncodeAnchor({ t: 'element', sel: decoded.sel, aid: decoded.aid, v: release });
        if (!encoded.ok) return fail();
        keys.push(encoded.sectionKey);
        continue;
      }
      const item = choiceItems[index] ?? (index === 0 ? items[located.index] : undefined);
      const sel = item?.path.replace(/^:scope > /, '');
      // Only transplant when the saved key was the plain path of that same
      // choice: a scoped selector minted in the frame keeps its own form.
      const prior = (index < saved.choices.length ? saved.choices[index].path : anchor.elements[0]?.path)
        ?.replace(/^:scope > /, '');
      const encoded = sel && prior === decoded.sel && !sel.includes('>>>')
        ? tryEncodeAnchor({ t: 'element', sel, v: release }) : undefined;
      if (encoded?.ok) { keys.push(encoded.sectionKey); continue; }
      const fallback = tryEncodeAnchor({ t: 'element', sel: decoded.sel, v: release });
      if (!fallback.ok) return fail();
      keys.push(fallback.sectionKey);
    }
    const nextAnchor = { ...anchor, elements,
      container: anchor.kind === 'block'
        ? { ...anchor.container, path: elements[0]?.path ?? anchor.container.path } : anchor.container };
    parked = undefined;
    dropOrphan(saved.key);
    // The key follows the block to its new anchor, with its text and its
    // stored retry, unless that key already holds another text: then the
    // old key is kept and the offer in the panel stays the way back.
    let key = saved.key;
    const followed = placeDraftKey(pageId, author.actorId, nextAnchor);
    if (followed !== saved.key && !drafts.has(followed)) {
      const text = drafts.body(saved.key);
      if (text) drafts.save(followed, text);
      drafts.clear(saved.key);
      const keptEntry = retries.get(createRetryKey(saved.key));
      if (keptEntry) {
        retries.set(createRetryKey(followed), keptEntry);
        retries.delete(createRetryKey(saved.key));
      }
      dropOrphan(followed);
      key = followed;
    }
    pick = { anchor: nextAnchor, box: located.box, choices, keys };
    pickKey = key;
    pickSerial++;
    port.stop();
    if (focusKey === saved.key) focusKey = key === saved.key ? undefined : key;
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
    // No stash here: parking would reopen this dialog at once. Every
    // closed text is offered in the panel, block included: when the block
    // has moved, its key no longer finds the text, and the offer is the
    // only way back. Tapping the block again removes the offer.
    if (pick && drafts.has(pickKey))
      offerOrphan({ key: pickKey, label: describe(pick.anchor, $translate).slice(0, 140), actorId: author.actorId });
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
    await post({body,sectionKey,target:{kind:'artifact',id:pageId},reviewAnchor:draft.anchor,draftKey:pickKey});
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
<!-- Reserve the desktop pin gutter before measuring the very first selection too. -->
<div class="reader-review" use:submitTouch class:marked={threads.length > 0 || !!tool} class:choosing={!!pick}
  data-anchor-survey={anchors.size ? pending ? 'pending' : 'settled' : undefined}>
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
        draftKey={pickKey} initialBody={drafts.body(pickKey)} kept={isDraftKept(pickKey)} {resumeDraft}
        onDraftChange={(text) => { drafts.save(pickKey, text); draftVersion++; }}/>
    {/key}
  {/if}
</div>
