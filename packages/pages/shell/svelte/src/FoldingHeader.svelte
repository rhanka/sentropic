<script module lang="ts">
  export type PeekMode = 'edge' | 'tap' | 'keyboard';
</script>

<script lang="ts">
  import { onDestroy, tick, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { Button } from '@sentropic/design-system-svelte';
  import { matchesToggleShortcut, TOGGLE_SHORTCUT } from '../../../core/src/header-contract.ts';
  import { translate } from './locale.ts';

  let { pinned, shown, enabled, onShow, onClose, onShortcut, focusFrame, children }: {
    pinned: boolean;
    shown: PeekMode | null;
    enabled: boolean;
    onShow: (mode: PeekMode) => void;
    onClose: () => void;
    onShortcut: () => void;
    focusFrame: () => void;
    children: Snippet;
  } = $props();

  const mouse = new MediaQuery('(hover: hover) and (pointer: fine)');
  const hidden = $derived(!pinned && !shown);
  const popupSelector = 'dialog[open], [role=dialog], [aria-modal=true], [role=menu]';
  let header = $state<HTMLDivElement>();
  let hovered = false;
  let restoreFocus: HTMLElement | undefined;
  let edgeTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  function popupOpen() {
    return Array.from(document.querySelectorAll(popupSelector)).some(node =>
      !node.closest('[inert]') && node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible');
  }

  export function show(mode: PeekMode) {
    if (!hidden || !enabled || popupOpen()) return;
    if (mode === 'keyboard') {
      const active = document.activeElement;
      restoreFocus = active instanceof HTMLElement && !active.closest('.header-access') ? active : undefined;
      void tick().then(() => {
        if (shown === 'keyboard') header?.querySelector<HTMLElement>('[data-header-pin]')?.focus({ preventScroll: true });
      });
    }
    onShow(mode);
  }

  function close() {
    if (!shown || popupOpen()) return;
    const active = document.activeElement;
    const restore = shown === 'keyboard' && (active === document.body || header?.contains(active));
    const previous = restoreFocus;
    restoreFocus = undefined;
    hovered = false;
    onClose();
    if (restore) {
      if (previous?.isConnected && previous !== document.body && !previous.closest('[inert]')) {
        previous.focus({ preventScroll: true });
      } else focusFrame();
    }
  }

  function underMouse() {
    return hovered || (mouse.current && header?.matches(':hover'));
  }

  export function detach() {
    if (header?.contains(document.activeElement)) focusFrame();
  }

  function clearEdge() {
    clearTimeout(edgeTimer);
    edgeTimer = undefined;
  }

  function edgeMove(event: PointerEvent) {
    if (event.pointerType !== 'mouse' || event.buttons) return clearEdge();
    edgeTimer ??= setTimeout(() => { clearEdge(); show('edge'); }, 180);
  }

  function scheduleClose(delay: number) {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      if (popupOpen()) scheduleClose(100);
      else if (!underMouse()) close();
    }, delay);
  }

  function pointerLeft(event: PointerEvent) {
    if (event.pointerType !== 'mouse') return;
    hovered = false;
    if (shown === 'edge') scheduleClose(320);
    if (shown === 'tap' && !closeTimer) scheduleClose(0);
    if (shown === 'keyboard' && !header?.contains(document.activeElement)) scheduleClose(0);
  }

  function focusChanged() {
    if (shown === 'keyboard' && !underMouse() && !header?.contains(document.activeElement)) close();
  }

  function keydown(event: KeyboardEvent) {
    if (!enabled || popupOpen()) return;
    if (event.key === 'Escape' && shown && event.isTrusted && !event.defaultPrevented) {
      event.preventDefault();
      close();
      return;
    }
    if (!matchesToggleShortcut(event, TOGGLE_SHORTCUT) || event.composedPath().some(node =>
      node instanceof Element && node.matches(popupSelector + ', .st-review-composer'))) return;
    event.preventDefault();
    if (pinned) onShortcut();
    else if (shown) close();
    else show('keyboard');
  }

  $effect(() => {
    if (shown === 'edge') scheduleClose(320);
    if (shown === 'tap') scheduleClose(5000);
    return () => { clearTimeout(closeTimer); closeTimer = undefined; hovered = false; };
  });
  onDestroy(clearEdge);
</script>

<svelte:window onkeydowncapture={keydown} onblur={() => { void tick().then(focusChanged); }} />
{#if hidden && enabled}
  <div class="header-access">
    <Button size="sm" onclick={() => show('keyboard')}>{$translate("Accéder à l’en-tête", 'Go to the header')}</Button>
  </div>
{/if}
<div class="folding-header" role="presentation" class:detached={!pinned} class:hidden inert={hidden} bind:this={header}
  onpointerenter={(event) => { if (event.pointerType === 'mouse') hovered = true; }}
  onpointerleave={pointerLeft} onfocusout={() => { void tick().then(focusChanged); }}>
  {@render children()}
</div>
{#if hidden && enabled && mouse.current}
  <div class="header-edge" role="presentation" aria-hidden="true" onpointermove={edgeMove} onpointerleave={clearEdge}
    onpointerdown={clearEdge}></div>
{/if}

<style>
  .folding-header { grid-row: 1; min-width: 0; }
  .detached, .header-edge { position: absolute; inset: 0 0 auto; z-index: 32; }
  .hidden { visibility: hidden; height: 0; overflow: hidden; }
  .header-edge { height: 4px; }
  .header-access { position: absolute; top: .25rem; left: .25rem; z-index: 34; }
  .header-access:not(:focus-within) { clip-path: inset(50%); }
</style>
