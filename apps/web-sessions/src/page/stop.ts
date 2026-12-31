import { isVisible } from './markdown.js';

export const visibleControls = (document: Document, selector: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(isVisible);

export const canPress = (element: HTMLElement) =>
  element.matches('button,input[type="button"],input[type="submit"],div[role="button"],span[role="button"]')
  && !element.matches(':disabled,[aria-disabled="true"]');

export function observeUntil<T>(document: Document, sample: () => T | undefined, ms: number, signal?: AbortSignal) {
  return new Promise<T | undefined>((resolve) => {
    const observer = new MutationObserver(() => check());
    const timer = setTimeout(() => check(true), ms);
    function finish(value?: T) {
      observer.disconnect();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(value);
    }
    function abort() { finish(); }
    function check(expired = false) {
      try {
        if (signal?.aborted) return finish();
        const value = sample();
        if (value !== undefined || expired) finish(value);
      } catch { finish(); }
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    signal?.addEventListener('abort', abort, { once: true });
    check();
  });
}

export async function stopInPage(document: Document, selector: string | undefined, bound: () => boolean) {
  if (!selector || !bound()) return 'uncertain';
  const controls = visibleControls(document, selector);
  if (!controls.length) return 'nothing_running';
  if (controls.length !== 1 || !canPress(controls[0]) || !bound()) return 'uncertain';
  controls[0].click();
  return await observeUntil(document, () => {
    if (!bound()) return 'uncertain';
    if (!visibleControls(document, selector).length) return 'stopped';
  }, 2_000) ?? 'uncertain';
}
