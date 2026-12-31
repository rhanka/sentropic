import { HEADER_NS, matchesToggleShortcut, TOGGLE_SHORTCUT, type PageHello, type PeekRequest } from '../../../core/src/header-contract.ts';

declare const pagesParentOrigin: string;

function pageHeader(origin: string) {
  if (parent === self || parent !== top || new URLSearchParams(location.search).get('view') === 'page') return;

  function greet() {
    const message: PageHello = { ns: HEADER_NS, type: 'page.hello' };
    for (const meta of document.head?.querySelectorAll('meta[name]') ?? []) {
      if (meta.getAttribute('name') === 'pages-header' && meta.getAttribute('content') === 'detached') {
        message.header = 'detached';
        break;
      }
    }
    parent.postMessage(message, origin);
    // Older open shells only recognize the original greeting.
    if (message.header) parent.postMessage({ ns: HEADER_NS, type: 'page.hello' } satisfies PageHello, origin);
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', greet, { once: true });
  else greet();

  let leavePending = false;
  let scrollXAtRequest = 0, scrollYAtRequest = 0;
  let lastScrollLeave = -Infinity;
  function post(via: PeekRequest['via']) {
    leavePending = via !== 'leave';
    scrollXAtRequest = scrollX;
    scrollYAtRequest = scrollY;
    parent.postMessage({ ns: HEADER_NS, type: 'page.peek-request', via } satisfies PeekRequest, origin);
  }
  function leave() {
    if (leavePending) post('leave');
  }

  function keydown(event: KeyboardEvent) {
    if (!matchesToggleShortcut(event, TOGGLE_SHORTCUT)) return;
    event.preventDefault();
    post('shortcut');
  }
  addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape') leave();
    // Author listeners registered after this script can claim the event.
    removeEventListener('keydown', keydown);
    addEventListener('keydown', keydown);
  }, true);
  addEventListener('pointerdown', event => { if (event.isTrusted) leave(); }, true);
  addEventListener('scroll', event => {
    if (Math.hypot(scrollX - scrollXAtRequest, scrollY - scrollYAtRequest) <= 2) return;
    // A peek opened by the shell gives the pin focus. A wheel over the frame
    // can still scroll this window without moving that focus or posting a peek.
    if (leavePending || (event.isTrusted && !document.hasFocus() && event.timeStamp - lastScrollLeave >= 100)) {
      lastScrollLeave = event.timeStamp;
      post('leave');
    }
  });

  let touch: { id: number; x: number; y: number; time: number; target: EventTarget | null } | undefined;
  let tap: typeof touch;
  function blocked(event: Event) {
    return !!getSelection()?.toString() || event.composedPath().some(node => node instanceof Element && (
      node.matches("a[href], area[href], button, input, textarea, select, summary, iframe, audio[controls], canvas, video, [contenteditable], [role=button], [role=link], [role=textbox], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [data-st-no-peek]") ||
      (node instanceof HTMLElement && node.hasAttribute('tabindex') && node.tabIndex >= 0) ||
      (node instanceof HTMLLabelElement && node.control !== null)));
  }
  function closeToStart(point: Touch, start: NonNullable<typeof touch>) {
    return point.identifier === start.id && Math.hypot(point.clientX - start.x, point.clientY - start.y) <= 10;
  }
  addEventListener('touchstart', event => {
    if (!event.isTrusted) return;
    tap = touch = undefined;
    if (event.touches.length !== 1 || blocked(event)) return;
    const point = event.touches[0];
    if (point.clientY >= 44) return;
    touch = { id: point.identifier, x: point.clientX, y: point.clientY, time: event.timeStamp, target: event.target };
  }, { capture: true, passive: true });
  addEventListener('touchmove', event => {
    if (event.isTrusted && touch && (event.touches.length !== 1 || !closeToStart(event.touches[0], touch))) touch = undefined;
  }, { capture: true, passive: true });
  addEventListener('touchcancel', event => { if (event.isTrusted) touch = tap = undefined; }, true);
  addEventListener('touchend', event => {
    if (!event.isTrusted) return;
    if (touch && event.changedTouches.length === 1 && event.touches.length === 0 &&
        event.timeStamp - touch.time <= 280 && closeToStart(event.changedTouches[0], touch) && !blocked(event)) tap = touch;
    touch = undefined;
  }, { capture: true, passive: true });

  function click(event: MouseEvent) {
    if (!event.isTrusted) return;
    const candidate = tap;
    tap = undefined;
    if (candidate && event.target === candidate.target && event.detail > 0 &&
        event.timeStamp - candidate.time < 650 && !blocked(event)) {
      // The click can be cancelled by any author listener, including on window.
      setTimeout(() => { if (!event.defaultPrevented && !getSelection()?.toString()) post('tap'); }, 0);
    }
  }
  addEventListener('click', click, true);
}

pageHeader(pagesParentOrigin);
