import { tick } from 'svelte';
import type { ElementEvents, ThreadAnchor, ThreadProperties } from '../ds/contract.ts';
import { focusLog } from '../ds/drawn.ts';
import { letterAt, lineOf } from '../ds/reading.ts';
import type { ThreadSurface } from './thread.ts';

export type Intent = <K extends keyof ElementEvents>(type: K, detail: ElementEvents[K]) => void;

/** The thread projection owns identities. Only local part numbers reach the document. */
export function scrollSurface(log: HTMLElement, update: (next: ThreadProperties) => void,
  offer: (visible: boolean, news: boolean) => void) {
  const doc = log.ownerDocument;
  const win = doc.defaultView!;
  const events = new win.EventTarget();
  const intent: Intent = (type, detail) => { events.dispatchEvent(new win.CustomEvent(type, { detail })); };
  let reading: ThreadProperties | undefined;
  let asked: string | undefined;
  let rest: ReturnType<typeof setTimeout> | undefined;
  let follow = true;
  let news = false;
  let top = 0;
  let disposed = false;

  function latest() {
    follow = true;
    news = false;
    log.scrollTop = log.scrollHeight;
    top = log.scrollTop;
    offer(false, false);
  }
  function measure() {
    if (!log.clientHeight) return;
    top = log.scrollTop;
    follow = log.scrollHeight - log.clientHeight - top <= 3;
    news &&= !follow;
    offer(!follow, news);
  }
  function older(byHand: boolean) {
    if (!reading || reading.loadingOlder || reading.hasOlder === false) return;
    asked = reading.messages[0]?.id;
    intent('st-thread-older', { byHand });
  }
  function checkTop() {
    const near = log.clientHeight && log.scrollTop <= 48 && reading?.hasOlder !== false &&
      reading?.messages[0]?.id !== asked;
    if (!near) { clearTimeout(rest); rest = undefined; }
    else if (!rest) rest = setTimeout(() => {
      rest = undefined;
      if (log.clientHeight && log.scrollTop <= 48) older(false);
    }, 1000);
  }
  function scrolled() {
    const up = log.scrollTop < top;
    measure();
    if (up && top <= 48) older(true);
    checkTop();
  }
  function resized() {
    if (disposed || !log.clientHeight) return;
    if (follow) latest();
    else measure();
    checkTop();
  }
  const sizes = new win.ResizeObserver(resized);
  sizes.observe(log);
  let content: Element | null = null;
  function observeContent() {
    if (content === log.firstElementChild) return;
    if (content) sizes.unobserve(content);
    content = log.firstElementChild;
    if (content) sizes.observe(content);
  }
  observeContent();
  const children = new win.MutationObserver(observeContent);
  children.observe(log, { childList: true });
  log.addEventListener('scroll', scrolled);

  const thread: ThreadSurface = {
    hidden: false,
    addEventListener: events.addEventListener.bind(events),
    assign(next) {
      const held = log.contains(doc.activeElement);
      news ||= !follow && reading?.messages.at(-1) !== next.messages.at(-1);
      reading = next;
      update(next);
      void tick().then(() => {
        if (disposed || reading !== next) return;
        if (held && doc.activeElement === doc.body) focusLog(log);
        resized();
      });
    },
    get atBottom() { return follow; },
    scrollToLatest(options) {
      latest();
      if (options?.focus) focusLog(log);
    },
    captureAnchor() {
      const y = log.getBoundingClientRect().top;
      for (const node of log.querySelectorAll<HTMLElement>('[data-part]')) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom <= y) continue;
        const character = rect.top < y ? letterAt(node, y + 10) : undefined;
        const line = character === undefined ? undefined : lineOf(node, character);
        return { messageId: node.dataset.message!, blockId: node.dataset.part, offset: rect.top - y,
          ...(line ? { character, line: line.top - y } : {}) };
      }
      return null;
    },
    restoreAnchor({ messageId, blockId, offset, character, line }: ThreadAnchor) {
      const pending = reading;
      void tick().then(() => {
        if (disposed || reading !== pending) return;
        const blocks = Array.from(log.querySelectorAll<HTMLElement>('[data-part]'));
        const node = blocks.find(el => el.dataset.part === blockId && el.dataset.message === messageId)
          ?? blocks.find(el => el.dataset.message === messageId);
        if (!node) return;
        const y = log.getBoundingClientRect().top;
        log.scrollTop += node.getBoundingClientRect().top - y - offset;
        const now = character === undefined ? undefined : lineOf(node, character);
        if (now && line !== undefined) log.scrollTop += now.top - y - line;
        measure();
      });
      return true;
    },
  };
  return {
    thread, intent, older,
    toggle(toolCallId: string, expanded: boolean) {
      follow = false;
      intent('st-tool-toggle', { toolCallId, expanded });
    },
    dispose() {
      disposed = true;
      clearTimeout(rest);
      children.disconnect();
      sizes.disconnect();
      log.removeEventListener('scroll', scrolled);
    },
  };
}
