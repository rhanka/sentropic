import { HEADER_NS, type HostState, type PeekRequest } from '../../../core/src/header-contract.ts';
import { boundToFrame, readFields, type NavigationBinding } from './reader-navigation.ts';

export function headerPreference(key: string | undefined) {
  const person = key?.split('.', 1)[0];
  const choiceKey = key && `pages.header.v1.${key}`;
  const tipKey = person && `pages.header-tip.v1.${person}`;
  function read(name: string | undefined) {
    try { return name ? localStorage.getItem(name) : null; } catch { return null; }
  }
  function write(name: string | undefined, value: string) {
    try { if (name) localStorage.setItem(name, value); } catch { /* this visit only */ }
  }
  return {
    pinned: read(choiceKey) !== 'detached',
    tipSeen: read(tipKey) === '1',
    save: (pinned: boolean) => write(choiceKey, pinned ? 'pinned' : 'detached'),
    markTipSeen: () => write(tipKey, '1'),
  };
}

type HeaderMessage = PeekRequest['via'] | 'hello';
type Incoming = Pick<MessageEvent, 'source' | 'origin' | 'data' | 'isTrusted' | 'ports'>;
export function readHeaderMessage(event: Incoming, binding: NavigationBinding): HeaderMessage | undefined {
  if (!event.isTrusted || event.ports.length || !boundToFrame(event, binding)) return;
  const hello = readFields(event.data, ['ns', 'type']);
  if (hello?.ns === HEADER_NS && hello.type === 'page.hello') return 'hello';
  const peek = readFields(event.data, ['ns', 'type', 'via']);
  if (peek?.ns === HEADER_NS && peek.type === 'page.peek-request' &&
      (peek.via === 'tap' || peek.via === 'shortcut' || peek.via === 'leave')) return peek.via;
}

export function peekLimiter() {
  let times: number[] = [];
  return (now: number) => {
    times = times.filter(time => now - time < 1000);
    if (times.length >= 2) return false;
    times.push(now);
    return true;
  };
}

type Target = { frame: HTMLIFrameElement; origin: string; release: string };
export function headerReplies(current: () => Target | undefined, pinned: () => boolean) {
  const greeted = new WeakSet<HTMLIFrameElement>();
  let lastReply = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function send(target: Target, state: boolean) {
    target.frame.contentWindow?.postMessage({
      ns: HEADER_NS, type: 'host.state', pinned: state,
    } satisfies HostState, target.origin);
  }

  return {
    hello(target: Target) {
      greeted.add(target.frame);
      clearTimeout(timer);
      const remaining = 100 - (performance.now() - lastReply);
      function reply() {
        const active = current();
        if (active?.frame !== target.frame || active.release !== target.release || active.origin !== target.origin) return;
        lastReply = performance.now();
        send(target, pinned());
      }
      if (remaining <= 0) reply();
      else timer = setTimeout(reply, Math.ceil(remaining));
    },
    changed(state: boolean) {
      const target = current();
      if (target && greeted.has(target.frame)) send(target, state);
    },
    stop: () => clearTimeout(timer),
  };
}
