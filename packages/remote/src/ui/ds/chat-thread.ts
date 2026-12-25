import { messageView } from './chat-message.ts';
import type { MessageView } from './chat-message.ts';
import type { ChatMessage, ElementEvents, ThreadAnchor, ThreadMethods, ThreadProperties } from './contract.ts';
import { drawn, make, mark, place } from './drawn.ts';
import type { Win } from './drawn.ts';
import { icon } from './icons.ts';
import { letterAt, lineOf } from './reading.ts';

/** The end is reached at this distance, in pixels. */
const NEAR = 3;
/** This close to the top, the person asks for what comes before. */
const TOP = 48;
/** The top stays in sight this long before it asks by itself: a session opened in passing asks for nothing. */
export const REST_MS = 1_000;
/** How far under the top edge the first line in sight is looked for. */
const LINE = 10;

interface Dom {
  readonly log: HTMLElement; readonly list: HTMLElement;
  /** What is said of the past: the way to it, or why it cannot be read. */
  readonly past: HTMLElement; readonly older: HTMLButtonElement; readonly notice: HTMLElement;
  readonly jump: HTMLButtonElement; readonly news: HTMLElement;
}

/** `st-chat-thread`: the conversation. It follows its end while the person reads there, and only then. */
export function chatThread(win: Win) {
  return class extends drawn<ThreadProperties>(win) implements ThreadMethods {
    #built: Dom | undefined;
    #views = new Map<string, MessageView>();
    #last: ChatMessage | undefined;
    #end = true;
    #past = false;
    #top = 0;
    #from = 0;
    #hidden = false;
    #news = false;
    #byHand = false;
    #rest: ReturnType<typeof setTimeout> | undefined;
    /** The first message above which something was already asked for. */
    #asked: string | undefined;
    readonly #sizes = new win.ResizeObserver(() => this.#resized());

    connectedCallback() {
      this.#sizes.observe(this.#dom.log);
      this.#sizes.observe(this.#dom.list);
      super.connectedCallback();
    }
    /** Out of the page nothing watches it: the window would keep the whole conversation of a closed session. */
    disconnectedCallback() {
      this.#sizes.disconnect();
      clearTimeout(this.#rest);
      this.#rest = undefined;
      this.#hidden = true; // The browser forgets the place of what leaves the page: it is put back on the way in.
    }

    get #dom(): Dom { return this.#built ??= this.#build(); }
    #build(): Dom {
      const doc = this.ownerDocument;
      const button = (kind: string, name: string, run: () => void) => {
        const node = make(doc, 'button', `st-button st-button--sm st-button--${kind} st-chatThread__${name}`);
        node.type = 'button';
        node.addEventListener('click', run);
        return node;
      };
      const log = make(doc, 'section', 'st-chatThread');
      const list = make(doc, 'div', 'st-chatThread__list');
      const past = make(doc, 'div', 'st-chatThread__past');
      const notice = make(doc, 'p', 'st-chatThread__notice');
      const older = button('ghost', 'older', () => this.#askOlder(true));
      const jump = button('secondary', 'newMessages', () => this.scrollToLatest({ focus: true }));
      const news = make(doc, 'span');
      jump.append(icon(doc, 'down'), news);
      log.setAttribute('role', 'log');
      log.tabIndex = 0;
      log.addEventListener('scroll', () => this.#scrolled());
      return { log, list, past, older, notice, jump, news };
    }

    draw() {
      const doc = this.ownerDocument;
      const { log, list, past, older, notice } = this.#dom;
      const { label, labels, messages, hasOlder, loadingOlder, olderNotice = '' } = this.props;
      // Where the person reads is known before anything is added.
      const follow = this.atBottom && !this.#byHand;
      const held = this.contains(doc.activeElement) ? doc.activeElement : null;
      const before = this.#views;
      this.#views = new Map(messages.map((message) => {
        const view = before.get(message.id) ?? messageView(doc, (detail, line) => this.#toggle(detail, line), (type, detail) => this.emit(type, detail));
        view.draw(message);
        return [message.id, view];
      }));
      log.setAttribute('aria-label', label);
      older.textContent = loadingOlder ? labels.loadingOlder : labels.older;
      mark(older, 'aria-disabled', loadingOlder && 'true');
      if (notice.textContent !== olderNotice) {
        // Keep translated compounds together without relying on a non-breaking hyphen glyph.
        const parts = olderNotice.split(/(\p{L}+(?:-\p{L}+)+)/u);
        notice.replaceChildren(...parts.map((part, index) =>
          index % 2 ? Object.assign(make(doc, 'span'), { textContent: part }) : part));
      }
      place(past, hasOlder ? [older] : olderNotice ? [notice] : []);
      place(list, [...this.#views.values()].map(({ node }) => node));
      // The place is there before the word: the line under a finger does not move when it comes. The last older messages take it.
      const [first] = before.keys();
      const above = messages.findIndex(({ id }) => id === first) > 0;
      this.#past = messages.length > 0 && (hasOlder !== false || olderNotice !== '' || (this.#past && !above));
      place(log, this.#past ? [past, list] : [list]);
      const last = messages.at(-1);
      if (last !== this.#last && !this.#byHand) this.#news = true;
      this.#last = last;
      if (follow) this.#follow(); else this.#measure();
      this.#offerEnd();
      if (held && !this.contains(held) && !this.contains(doc.activeElement)) log.focus({ preventScroll: true });
      this.#atRest();
    }

    get atBottom(): boolean {
      const { log } = this.#dom;
      // Out of sight nothing can be measured, and some browsers forget the place: it is put back.
      if (!log.clientHeight) return this.#end;
      if (this.#hidden) {
        this.#hidden = false;
        if (this.#end) this.#follow(); else log.scrollTop = this.#top;
      }
      // A content that grows is not a move of the person: only another place is one.
      if (log.scrollTop !== this.#top) this.#measure();
      return this.#end;
    }

    scrollToLatest(options?: { readonly focus?: boolean }) {
      this.#follow();
      this.#offerEnd();
      if (options?.focus) this.#dom.log.focus({ preventScroll: true });
    }

    captureAnchor(): ThreadAnchor | null {
      const { top } = this.#dom.log.getBoundingClientRect();
      for (const [messageId, { parts }] of this.#views) {
        for (const [blockId, { node }] of parts) {
          const box = node.getBoundingClientRect();
          if (box.bottom <= top) continue;
          const offset = box.top - top;
          const character = offset < 0 ? letterAt(node, top + LINE) : undefined;
          const line = character === undefined ? undefined : lineOf(node, character);
          return { messageId, blockId, offset, ...(line ? { character, line: line.top - top } : {}) };
        }
      }
      return null;
    }

    restoreAnchor({ messageId, blockId, offset, character, line }: ThreadAnchor): boolean {
      const { log } = this.#dom;
      const view = this.#views.get(messageId);
      if (!view) return false;
      const node = view.parts.get(blockId ?? '')?.node ?? view.node;
      const { top } = log.getBoundingClientRect();
      log.scrollTop += node.getBoundingClientRect().top - top - offset;
      // A text that has grown by its beginning: the line comes back, not the first line of the text.
      const now = character === undefined ? undefined : lineOf(node, character);
      if (now) log.scrollTop += now.top - (line === undefined ? lineOf(node, 0)!.top : top + line);
      this.#measure();
      this.#offerEnd();
      return true;
    }

    #follow() {
      const { log } = this.#dom;
      log.scrollTop = log.scrollHeight;
      if (log.clientHeight) this.#top = log.scrollTop;
      this.#end = true;
    }

    #measure() {
      const { log } = this.#dom;
      if (!log.clientHeight) return;
      this.#top = log.scrollTop;
      this.#end = log.scrollHeight - log.clientHeight - log.scrollTop <= NEAR;
    }

    /** The way back to the end, and whether something arrived there. */
    #offerEnd() {
      const { log, jump, news } = this.#dom;
      const { labels } = this.props;
      this.#news &&= !this.#end;
      if (labels) {
        news.textContent = this.#news ? labels.newActivity : '';
        jump.setAttribute('aria-label', labels.latest);
      }
      const held = this.#end && this.ownerDocument.activeElement === jump;
      place(this, this.#end ? [log] : [log, jump]);
      if (held) log.focus({ preventScroll: true });
    }

    #scrolled() {
      const { log } = this.#dom;
      if (!log.clientHeight) return;
      const up = log.scrollTop < this.#from;
      this.#from = log.scrollTop;
      if (this.atBottom === this.contains(this.#dom.jump)) this.#offerEnd();
      if (up && log.scrollTop <= TOP) this.#askOlder(true);
    }

    #resized() {
      if (!this.#dom.log.clientHeight) { this.#hidden = true; return; }
      if (this.atBottom) this.#follow(); else this.#measure();
      this.#offerEnd();
      this.#atRest();
    }

    #askOlder(byHand: boolean) {
      const { hasOlder, loadingOlder, messages } = this.props;
      if (hasOlder === false || loadingOlder) return;
      this.#asked = messages[0]?.id;
      this.emit('st-thread-older', { byHand });
    }

    get #topInSight(): boolean {
      const { log } = this.#dom;
      const { hasOlder, messages } = this.props;
      return hasOlder !== false && messages[0]?.id !== this.#asked && log.clientHeight > 0 && log.scrollTop <= TOP;
    }

    /** A conversation shorter than its place cannot be scrolled: its top asks too, once for each first message. */
    #atRest() {
      if (this.#rest !== undefined || !this.#topInSight) return;
      this.#rest = setTimeout(() => {
        this.#rest = undefined;
        if (this.#topInSight) this.#askOlder(false);
      }, REST_MS);
    }

    /** What a person opens stays under their eyes: the thread does not run to its end. */
    #toggle(detail: ElementEvents['st-tool-toggle'], line: HTMLElement) {
      const { log } = this.#dom;
      this.#byHand = true;
      try { this.emit('st-tool-toggle', detail); } finally { this.#byHand = false; }
      // The way back to the end takes its place from the last lines: this one moves above it.
      const under = line.getBoundingClientRect().bottom - log.getBoundingClientRect().bottom;
      if (under > 0) log.scrollTop += under;
    }
  };
}
