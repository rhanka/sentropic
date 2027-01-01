import assert from 'node:assert/strict';
import { flushSync } from '#remote-shell';
import { Window } from 'happy-dom';
import type { BrowserFrame, BrowserRecord } from '../../../src/broker/protocol.ts';
import type { CatalogueRow } from '../../../src/catalogue/read-model.ts';
import type { BrowserHandlers, BrowserTransport } from '../../../src/ui/catalogue/transport.ts';
import type { TerminalCallbacks, TerminalSurface } from '../../../src/ui/terminal/xterm.ts';

export const mobileViewport = { width: 390, height: 844 };

type WithoutEnvelope<T> = T extends unknown ? Omit<T, 'v' | 's'> : never;

class SocketFixture implements BrowserTransport {
  readonly sent: BrowserRecord[] = [];
  closed = false;
  #sequence = 0;
  readonly handlers: BrowserHandlers;

  constructor(handlers: BrowserHandlers) {
    this.handlers = handlers;
  }

  send(record: BrowserRecord) { this.sent.push(record); return true; }
  close() { this.closed = true; }
  ready() { this.handlers.open(); }
  /** What the site says of itself first on each link: here it serves, and it asks for no passkey. */
  serves() {
    this.emit({ t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true, latches: [],
      brokerFencePending: false, persisted: true, stateGeneration: '1', recoveryAvailable: false });
  }
  emit(data: WithoutEnvelope<BrowserFrame>) {
    const frame = { ...data, v: 1, s: ++this.#sequence } as BrowserFrame;
    this.handlers.frame(frame, Buffer.byteLength(JSON.stringify(frame)));
  }
}

export function browserFixture() {
  const window = new Window({ url: 'https://remote.example/', ...mobileViewport });
  // One stable realm per test process. Svelte delegates to the document it saw at mount, even when
  // several fixtures are alive at once. Each fixture still owns its own root, storage and sockets.
  if (!globalThis.document) {
    const realm = new Window({ url: 'https://remote.example/' });
    for (const key of ['window', 'document', 'Node', 'Text', 'Comment', 'Element', 'HTMLElement', 'HTMLMediaElement',
      'HTMLButtonElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'ResizeObserver', 'Event', 'KeyboardEvent',
      'SVGElement', 'DocumentFragment', 'MutationObserver', 'CustomEvent'] as const) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: realm[key] });
    }
    Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: realm.matchMedia.bind(realm) });
  }
  const root = window.document.createElement('main');
  window.document.body.append(root);
  const sockets: SocketFixture[] = [];
  const surfaces: (TerminalSurface & { panel: HTMLElement; chunks: Uint8Array[]; disposed: boolean; focusCount: number; callbacks: TerminalCallbacks })[] = [];
  return {
    window, root: root as unknown as HTMLElement,
    connect(handlers: BrowserHandlers) {
      const socket = new SocketFixture(handlers);
      sockets.push(socket);
      return socket;
    },
    sockets, surfaces,
    terminal(host: HTMLElement, callbacks: TerminalCallbacks) {
      const surface = {
        // Inspect the controller in isolation for tests with an existing lease.
        panel: host.closest('section')!.parentElement!, callbacks, cols: 42, rows: 18, chunks: [] as Uint8Array[], disposed: false, focusCount: 0,
        write(bytes: Uint8Array, _reply: ((data: string) => void) | undefined, done: () => void) {
          this.chunks.push(bytes);
          done();
        },
        reset() { this.chunks.length = 0; },
        setInputEnabled() {},
        focus() { this.focusCount++; },
        dispose() { this.disposed = true; this.reset(); host.replaceChildren(); },
      };
      surfaces.push(surface);
      return surface;
    },
  };
}

/** A button by its name or by its visible words: a name can say more than them. */
export function button(root: HTMLElement, label: string): HTMLButtonElement {
  // Recovery and stop-order scenarios use the command name from before the shared bar.
  if (label === 'Stop all') label = 'Disconnect Remote';
  flushSync();
  const element = [...root.querySelectorAll('button')].find((item) => [item.getAttribute('aria-label'), item.textContent?.trim()].includes(label) ||
    (item.hasAttribute('data-session-id') && named(item, label)));
  if (!element) throw new Error('Missing button ' + label);
  return element;
}

/** Only an available row can open its conversation. Scoped to the list, even when names collide. */
/** The spoken name of a session ends with its state. */
const named = (row: Element, label: string) => row.getAttribute('aria-label')?.startsWith(label + ' · ') || row.getAttribute('aria-label') === label;

export function openConversation(root: HTMLElement, label: string): HTMLButtonElement {
  const row = [...root.querySelectorAll<HTMLButtonElement>('button[data-session-id]:not([aria-disabled])')]
    .find(button => named(button, label));
  if (!row) throw new Error('Missing available session ' + label);
  return row;
}

/** Chooses a language in the header, as a person does. */
export function speak(root: HTMLElement, choice: 'fr' | 'en' | 'browser'): void {
  root.querySelector<HTMLButtonElement>('button[aria-controls="language-choices"]')!.click();
  flushSync();
  root.querySelectorAll<HTMLButtonElement>('#language-choices button')[['browser', 'fr', 'en'].indexOf(choice)].click();
  flushSync();
}

export const work: CatalogueRow = { sid: 'session-1', name: 'Build review', operable: true, workStatus: 'working', cliHost: 'Codex' };

export function snapshotPart(catSeq: number, nodeId: string, snapId: string, rows: CatalogueRow[]) {
  return { t: 'cat.snapshot.part', ch: 1, catSeq, nodeId, snapId, part: 0, rows } as const;
}

export function snapshotEnd(catSeq: number, nodeId: string, snapId: string, truncatedRows = 0) {
  return { t: 'cat.snapshot.end', ch: 1, catSeq, nodeId, snapId, partCount: 1, totalRows: 1, truncatedRows } as const;
}

export const address = { ch: 2, sid: work.sid, incarnation: 'fixture-instance', generation: '3' };
/** A program that has written nothing yet. */
export const opened = {
  ...address, t: 'term.opened', status: 'live', latestSeq: 0, gap: false, modePrefix: '',
  controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
} as const;

export const ansiOutput = '\x1b[2J\x1b[1;1H\x1b[1;38;2;240;160;20mBUILD\x1b[0m\r\n✅ ready\r\n\x1b[?25l';
export const hostileOutput = '\x1b]52;c;Y2xpcGJvYXJk\x07\x1b]52;c;?\x1b\\\x1b[6n\x1b[>c\x1b]11;?\x07';

export async function assertCspCleanHtml(
  html: string,
  expected: { readonly scripts: readonly string[]; readonly stylesheets: readonly string[] },
): Promise<void> {
  // Compare the exact allowlist paths. The HTTP test checks each version against the served bytes.
  const assetPath = (url: string | null) => url?.replace(/\?v=[a-f0-9]{16}$/u, '');
  const win = new Window({ url: 'https://remote.example/' });
  try {
    const doc = new win.DOMParser().parseFromString(html, 'text/html');
    assert.equal(doc.querySelectorAll('style').length, 0, 'Unexpected <style> element');
    const scripts = [...doc.querySelectorAll('script')];
    assert.equal(scripts.length, expected.scripts.length, 'Unexpected <script> count');
    assert.deepEqual(
      scripts.map((el) => assetPath(el.getAttribute('src'))),
      [...expected.scripts],
      'Unexpected <script src> list',
    );
    for (const script of scripts) {
      assert.equal(script.textContent?.trim() ?? '', '', 'Inline script content forbidden');
      assert.equal(script.getAttribute('type'), 'module', 'Script must use type="module"');
      const attrNames = [...script.attributes].map((attr) => attr.name.toLowerCase()).sort();
      assert.deepEqual(attrNames, ['src', 'type'], 'Unexpected attributes on <script>');
    }
    const links = [...doc.querySelectorAll('link')];
    for (const link of links) {
      const rel = link.getAttribute('rel');
      assert.ok(rel === 'stylesheet' || rel === 'manifest' || rel === 'apple-touch-icon', `Unexpected <link rel>: ${rel}`);
      const href = link.getAttribute('href');
      assert.ok(href && /^\/assets\/[\w.-]+(?:\?v=[a-f0-9]{16})?$/u.test(href), `Unexpected <link href>: ${href}`);
      const parsed = new URL(href, 'https://remote.example/');
      assert.equal(parsed.origin, 'https://remote.example', `Cross-origin <link href>: ${href}`);
      assert.ok(parsed.pathname.startsWith('/assets/') && parsed.pathname !== '/assets/', `Non-asset <link href>: ${href}`);
    }
    assert.deepEqual(
      links.filter((el) => el.getAttribute('rel') === 'stylesheet').map((el) => assetPath(el.getAttribute('href'))),
      [...expected.stylesheets],
      'Unexpected stylesheet <link href> list',
    );
    for (const el of [...doc.querySelectorAll('*')]) {
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        assert.equal(name.startsWith('on'), false, `Inline event handler attribute forbidden: ${name}`);
        assert.notEqual(name, 'style', 'Inline style attribute forbidden');
        if (name === 'href' || name === 'src' || name === 'action') {
          const val = (attr.value ?? '').trim().toLowerCase();
          assert.equal(val.startsWith('javascript:') || val.startsWith('data:'), false, `Unsafe URL scheme in ${name}`);
        }
      }
    }
  } finally {
    await win.happyDOM.close();
  }
}

// The one place that may say the word: Svelte 5.55.7, src/internal/client/dom/elements/attributes.js, get_setters.
// It lists the properties that a spread may never write, and writes nothing. Another shape or a second place fails.
const svelteRefusal = /(?<![\w$.])([\w$]+) !== "innerHTML" && \1 !== "textContent" && \1 !== "innerText" && setters\.push\(\1\)/gu;

// The version is the one that build-pane.mjs of chat-ui writes in the bundle. The installed Svelte can be another one.
// esbuild gathers the legal comments of the packages at the end, with (* *) as their marks.
const svelteRecord = /[/(]\*! Compiled with Svelte (\S+) \*[/)]/gu;

export function assertNoDomHtmlSinks(bundleJs: string): void {
  if (bundleJs.match(svelteRefusal)) {
    assert.deepEqual([...bundleJs.matchAll(svelteRecord)].map(([, version]) => version), ['5.55.7'],
      'only the reviewed Svelte version may carry the exclusion');
  }
  assert.ok((bundleJs.match(svelteRefusal) ?? []).length <= 1, 'one Svelte runtime at most');
  assert.doesNotMatch(bundleJs.replace(svelteRefusal, ''), /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
}
