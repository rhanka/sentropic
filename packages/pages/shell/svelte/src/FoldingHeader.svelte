<script module lang="ts">
  export type PeekMode = 'edge' | 'tap' | 'keyboard';
</script>

<script lang="ts">
  import { onDestroy, tick, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { Button, Notification } from '@sentropic/design-system-svelte';
  import { matchesToggleShortcut, TOGGLE_SHORTCUT } from '../../../core/src/header-contract.ts';
  import { locale, translate } from './locale.ts';

  let { pinned, shown, canDetach, tipSeen, shortcut, onTip, onShow, onClose, onShortcut, focusFrame, children }: {
    pinned: boolean;
    shown: PeekMode | null;
    canDetach: boolean;
    tipSeen: boolean;
    shortcut: string;
    onTip: () => void;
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
  let tip = $state(false);
  let shieldHeight = $state(0);
  let hovered = false;
  let ignorePageLeaveUntil = 0;
  let restoreFocus: HTMLElement | undefined;
  let edgeTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  let shieldTimer: ReturnType<typeof setTimeout> | undefined;

  function popupOpen() {
    return Array.from(document.querySelectorAll(popupSelector)).some(node =>
      !node.closest('[inert]') && node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible');
  }

  export function show(mode: PeekMode) {
    if (!hidden || popupOpen()) return;
    // Give readers time to reach the pin even if the published page keeps posting leave.
    if (mode !== 'edge') ignorePageLeaveUntil = performance.now() + 1000;
    if (mode === 'keyboard') {
      const active = document.activeElement;
      restoreFocus = active instanceof HTMLElement && !active.closest('.header-access') ? active : undefined;
      void tick().then(() => {
        if (shown === 'keyboard') {
          const target = header?.querySelector<HTMLElement>('[data-header-pin]') ?? header?.querySelector('a');
          target?.focus({ preventScroll: true });
        }
      });
    }
    onShow(mode);
  }

  function close() {
    if (!shown || popupOpen()) return;
    const active = document.activeElement;
    const restore = header?.contains(active) || (shown === 'keyboard' && active === document.body);
    const previous = shown === 'keyboard' ? restoreFocus : undefined;
    restoreFocus = undefined;
    hovered = false;
    onClose();
    if (restore) {
      if (previous?.isConnected && previous !== document.body && !previous.closest('[inert]')) {
        previous.focus({ preventScroll: true });
      } else {
        focusFrame();
        void tick().then(() => {
          if (document.activeElement === document.body) {
            document.querySelector<HTMLButtonElement>('.header-access button')?.focus({ preventScroll: true });
          }
        });
      }
    }
  }

  function underMouse() {
    return hovered || (mouse.current && header?.matches(':hover'));
  }

  export function leavePage(fromFrame = false) {
    if (fromFrame && performance.now() < ignorePageLeaveUntil) return;
    if (shown && shown !== 'edge' && !underMouse()) close();
  }

  export function detach(pointer: boolean) {
    if (header?.contains(document.activeElement)) focusFrame();
    if (pointer && header) {
      shieldHeight = header.getBoundingClientRect().height;
      clearTimeout(shieldTimer);
      shieldTimer = setTimeout(() => { shieldHeight = 0; }, 300);
    }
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
    if (event.key === 'Escape' && shown && event.isTrusted && !event.defaultPrevented && !popupOpen()) {
      event.preventDefault();
      close();
      return;
    }
    if (!matchesToggleShortcut(event, TOGGLE_SHORTCUT) || event.composedPath().some(node =>
      node instanceof Element && node.matches(popupSelector + ', .st-review-composer')) || popupOpen()) return;
    if (pinned && !canDetach) return;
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
  $effect(() => {
    if (pinned) {
      clearTimeout(tipTimer);
      tip = false;
    } else if (canDetach && !tipSeen) {
      tip = true;
      onTip();
      tipTimer = setTimeout(() => { tip = false; }, 6000);
    }
  });
  onDestroy(() => {
    clearEdge();
    clearTimeout(tipTimer);
    clearTimeout(shieldTimer);
  });
</script>

<svelte:window onkeydowncapture={keydown} onscroll={() => leavePage()} onblur={() => { void tick().then(focusChanged); }} />
{#if hidden}
  <div class="header-access">
    <Button size="sm" onclick={() => show('keyboard')}>{$translate("Accéder à l’en-tête", 'Go to the header')}</Button>
  </div>
{/if}
<div class="folding-header" role="presentation" class:detached={!pinned} class:hidden inert={hidden} bind:this={header}
  onpointerenter={(event) => { if (event.pointerType === 'mouse') hovered = true; }}
  onpointerleave={pointerLeft} onfocusout={() => { void tick().then(focusChanged); }}>
  {@render children()}
</div>
{#if hidden && mouse.current}
  <div class="header-edge" role="presentation" aria-hidden="true" onpointermove={edgeMove} onpointerleave={clearEdge}
    onpointerdown={clearEdge}></div>
{/if}
{#if hidden && shieldHeight}
  <div class="header-shield" aria-hidden="true" style:height={shieldHeight + 'px'}
    onpointerdown={(event) => event.preventDefault()}></div>
{/if}
{#if tip && !pinned && canDetach}
  <div class="header-tip">
    <Notification locale={$locale} dismissible onDismiss={() => { tip = false; }} title={mouse.current
      ? $translate(`Pour revoir l’en-tête, laissez la souris tout en haut ou appuyez sur ${shortcut}.`,
        `To show the header, rest the mouse at the very top or press ${shortcut}.`)
      : $translate("Pour revoir l’en-tête, touchez un espace libre tout en haut.",
        'To show the header, tap a blank space at the very top.')} />
  </div>
{/if}

<style>
  .folding-header { grid-row: 1; min-width: 0; }
  .detached, .header-edge, .header-shield { position: absolute; inset: 0 0 auto; z-index: 32; }
  .hidden { visibility: hidden; height: 0; overflow: hidden; }
  .header-edge { height: 4px; }
  .header-shield { z-index: 33; }
  .header-access { position: absolute; top: .25rem; left: .25rem; z-index: 34; }
  .header-access:not(:focus-within) { clip-path: inset(50%); }
  .header-tip {
    position: absolute;
    inset: auto var(--st-spacing-4) var(--st-spacing-4);
    z-index: 32;
    margin-inline: auto;
    width: fit-content;
    max-width: calc(100% - 2 * var(--st-spacing-4));
    --st-component-notification-accentWidth: 1px;
    --st-component-notification-accent: var(--st-semantic-border-subtle);
  }
  .header-tip :global(.st-notification) {
    border: 1px solid var(--st-semantic-border-subtle);
    border-radius: var(--st-radius-md);
    box-shadow: 0 8px 24px #0002;
  }
</style>
