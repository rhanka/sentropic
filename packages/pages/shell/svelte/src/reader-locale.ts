import type { HeaderLocale } from '@sentropic/site-header';
import { boundToFrame, readFields } from './reader-navigation.ts';

const localeType = 'pages.locale.v1';
const interval = 300;
type Target = { frame: HTMLIFrameElement; origin: string; release: string };
type Incoming = Pick<MessageEvent, 'source' | 'origin' | 'data' | 'isTrusted' | 'ports'>;

export function readerLocale(
  current: () => Target | undefined,
  getLocale: () => HeaderLocale,
  setLocale: (locale: HeaderLocale) => void,
) {
  let loaded: Target | undefined;
  let lastReceived = -Infinity;
  let lastSent = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function active() {
    const target = current();
    if (target && loaded?.frame === target.frame && loaded.release === target.release && loaded.origin === target.origin) {
      return target;
    }
  }

  function stop() {
    clearTimeout(timer);
  }

  function send() {
    const target = active();
    if (!target) return;
    lastSent = performance.now();
    target.frame.contentWindow?.postMessage({ type: localeType, locale: getLocale() }, target.origin);
  }

  function changed() {
    stop();
    if (!active()) return;
    const wait = interval - (performance.now() - lastSent);
    if (wait > 0) timer = setTimeout(send, Math.ceil(wait));
    else send();
  }

  return {
    loaded() {
      loaded = current();
      changed();
    },
    changed,
    receive(event: Incoming) {
      const target = active();
      if (!target || !event.isTrusted || event.ports.length ||
          !boundToFrame(event, { frame: target.frame.contentWindow, targetOrigin: target.origin, reading: true })) return;
      const data = readFields(event.data, ['type', 'locale']);
      if (data?.type !== localeType || (data.locale !== 'fr' && data.locale !== 'en')) return;
      const now = performance.now();
      if (now - lastReceived < interval) return;
      lastReceived = now;
      stop();
      if (data.locale !== getLocale()) setLocale(data.locale);
    },
    stop,
  };
}
