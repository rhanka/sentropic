export const TOGGLE_SHORTCUT = { code: 'KeyH', altKey: true } as const;

export const HEADER_NS = 'sentropic.host.v2';
export type PeekRequest = { ns: typeof HEADER_NS; type: 'page.peek-request'; via: 'tap' | 'shortcut' | 'leave' };
export type PageHello = { ns: typeof HEADER_NS; type: 'page.hello'; header?: 'detached' };
export type HostState = { ns: typeof HEADER_NS; type: 'host.state'; pinned: boolean };

// Shared by the shell and the raw-document browser build.
export function matchesToggleShortcut(event: KeyboardEvent, shortcut: typeof TOGGLE_SHORTCUT): boolean {
  return event.code === shortcut.code && event.altKey === shortcut.altKey &&
    event.isTrusted && !event.defaultPrevented && !event.ctrlKey && !event.metaKey &&
    !event.shiftKey && !event.repeat && !event.isComposing &&
    !event.composedPath().some(node => node instanceof Element &&
      (node.matches("input, textarea, select, [contenteditable], [role=textbox]") ||
        (node instanceof HTMLElement && node.isContentEditable)));
}
