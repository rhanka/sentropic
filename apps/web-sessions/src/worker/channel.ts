import type { Delivery, Refusal, SessionEvent, SessionPage, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { browser } from '../browser.js';
import type { PageCommand } from '../page/main.js';
import { text } from '../panel/text.js';
import { providerFor, sitePattern } from '../sites/addresses.js';
import { enabledSite } from '../sites/grants.js';
import type { SessionPagePort } from './provider.js';
import { samePage, type PageTarget } from './sites.js';

export type Binding = Extract<PageCommand, { binding: unknown }>['binding'];
export type PagePortOptions = { binding(record: SessionRecord): Promise<Binding>; start: SessionPagePort['start'] };
type Active<T> = { target: PageTarget; sessionId: string; handle: T };
const terminal = (event: SessionEvent) => event.type === 'done' || event.type === 'refused';

export function createPageChannel() {
  const sending = new Map<number, Active<{ inputId: string; press: () => Promise<boolean> }>>();
  const following = new Map<number, Active<{ watchId: string; enqueue: (event: SessionEvent) => void }>>();
  const accepts = (operation: Active<unknown> | undefined, target: PageTarget, session: unknown) =>
    operation?.sessionId === session && operation !== undefined && samePage(operation.target, target);
  const request = <T>(target: PageTarget, command: PageCommand) =>
    browser.tabs.sendMessage<T>(target.tabId, command, { documentId: target.documentId });
  const ping = (target: PageTarget) => request<{ ok?: boolean }>(target, { type: 'web-sessions:page', action: 'ping' });
  const cancel = (target: PageTarget, operation?: 'send' | 'follow') => {
    void request(target, { type: 'web-sessions:page', action: 'cancel', operation }).catch(() => undefined);
  };

  async function targetForTab(tabId: number, address: string): Promise<PageTarget> {
    const pattern = sitePattern(address);
    if (!pattern || !await enabledSite(pattern)) throw Error('site_off');
    const [frame] = await browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => location.href, args: [] });
    if (frame?.result !== address || !frame.documentId) throw Error('wrong_session');
    return { tabId, address, documentId: frame.documentId };
  }

  async function locate({ address }: Pick<SessionRecord, 'address'>): Promise<PageTarget | Refusal> {
    const pattern = sitePattern(address);
    if (!pattern || !await enabledSite(pattern)) return 'site_off';
    const parsed = new URL(address);
    const provider = providerFor(address);
    const tabs = (await browser.tabs.query({})).filter(tab => {
      if (tab.id === undefined || !tab.url) return false;
      if (tab.url === address) return true;
      if (provider !== 'chatgpt-web' && provider !== 'gemini-web') return false;
      const other = new URL(tab.url);
      return other.origin === parsed.origin && other.pathname === parsed.pathname;
    });
    if (tabs.length !== 1) return tabs.length ? 'ambiguous' : 'not_open';
    if (tabs[0].url !== address) return 'wrong_session';
    return targetForTab(tabs[0].id!, address).catch(() => 'wrong_session' as const);
  }

  async function ensurePage(target: PageTarget) {
    await navigator.locks.request(`web-sessions:page:${target.documentId}`, async () => {
      if ((await ping(target).catch(() => undefined))?.ok) return;
      await browser.scripting.executeScript({ target: { tabId: target.tabId, documentIds: [target.documentId] }, files: ['page.js'] });
      for (let attempt = 0; attempt < 10; attempt++) {
        if ((await ping(target).catch(() => undefined))?.ok) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw Error('site_changed');
    });
  }

  return {
    targetForTab,
    locate,
    async command<T>(target: PageTarget, command: PageCommand) {
      await ensurePage(target);
      return request<T>(target, command);
    },
    revokeOutside(patterns: readonly string[] = []) {
      for (const operation of sending.values()) {
        if (!patterns.includes(sitePattern(operation.target.address) ?? '')) cancel(operation.target);
      }
      for (const operation of following.values()) {
        if (patterns.includes(sitePattern(operation.target.address) ?? '')) continue;
        cancel(operation.target);
        operation.handle.enqueue({ type: 'refused', data: { reason: 'site_off' } });
      }
    },
    async receive(message: Record<string, unknown>, target: PageTarget): Promise<boolean> {
      if (message.type === 'web-sessions:page-ready') return Object.keys(message).length === 1;
      if (message.address !== target.address) return false;
      if (message.type === 'web-sessions:pressing') {
        const send = sending.get(target.tabId);
        if (!send || !accepts(send, target, message.sessionId) || send.handle.inputId !== message.inputId) return false;
        const current = await locate(target);
        return typeof current !== 'string' && samePage(current, target) && await send.handle.press();
      }
      if (message.type === 'web-sessions:session-event') {
        const follow = following.get(target.tabId);
        const event = message.event as SessionEvent | undefined;
        if (!follow || !accepts(follow, target, message.sessionId) || message.watchId !== follow.handle.watchId || !event
          || !['content_delta', 'content_replace', 'done', 'refused'].includes(event.type)) return false;
        follow.handle.enqueue(event);
        return true;
      }
      return false;
    },
    port(options: PagePortOptions): SessionPagePort {
      return {
        locate, start: options.start,
        async reopen(record, signal) {
          const target = await locate(record);
          if (typeof target !== 'string') return;
          if (target !== 'not_open') throw Error(target);
          if ((await options.binding(record)).firstQuestion !== undefined) throw Error('not_open');
          signal.throwIfAborted();
          await browser.tabs.create({ url: record.address, active: true });
          for (let attempt = 0; attempt < 60; attempt++) {
            signal.throwIfAborted();
            if (typeof await locate(record) !== 'string') return;
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          throw Error('not_open');
        },
        async read(target, record, before) {
          await ensurePage(target);
          const binding = await options.binding(record);
          const reply = await request<SessionPage | { reason: Refusal }>(target, { type: 'web-sessions:page', action: 'read', binding, before });
          if ('reason' in reply) throw Error(reply.reason);
          return reply;
        },
        async send(target, record, input, signal, press) {
          const { tabId } = target;
          if (sending.has(tabId)) return { inputId: input.inputId, disposition: 'refused', reason: 'busy' };
          const abort = () => cancel(target, 'send');
          sending.set(tabId, { target, sessionId: record.id, handle: { inputId: input.inputId, press } });
          try {
            await ensurePage(target);
            const binding = await options.binding(record);
            const current = await locate(record);
            if (typeof current === 'string' || !samePage(target, current)) {
              return { inputId: input.inputId, disposition: 'refused', reason: typeof current === 'string' ? current : 'wrong_session' };
            }
            signal.throwIfAborted();
            signal.addEventListener('abort', abort, { once: true });
            const reply = await request<Delivery | { reason: Refusal }>(target, {
              type: 'web-sessions:page', action: 'send', binding, request: input, labels: text.strip,
            });
            return 'disposition' in reply ? reply : { inputId: input.inputId, disposition: 'refused', reason: reply.reason };
          } finally { signal.removeEventListener('abort', abort); sending.delete(tabId); }
        },
        async *follow(target, record, cursor, signal) {
          const { tabId } = target;
          if (following.has(tabId)) { yield { type: 'refused', data: { reason: 'busy' } }; return; }
          const events: SessionEvent[] = [];
          let wake: (() => void) | undefined;
          let finished = false;
          let heartbeat: ReturnType<typeof setInterval> | undefined;
          const abort = () => wake?.();
          const enqueue = (event: SessionEvent) => {
            if (events.length === 256) events.splice(0, events.length, { type: 'refused', data: { reason: 'site_changed' } });
            else events.push(event);
            wake?.();
          };
          const watchId = crypto.randomUUID();
          following.set(tabId, { target, sessionId: record.id, handle: { watchId, enqueue } });
          try {
            await ensurePage(target);
            const binding = await options.binding(record);
            signal.throwIfAborted();
            signal.addEventListener('abort', abort, { once: true });
            const reply = await request<{ ok?: boolean; reason?: Refusal }>(target,
              { type: 'web-sessions:page', action: 'follow', binding, cursor, watchId, labels: text.strip });
            if (!reply.ok) { yield { type: 'refused', data: { reason: reply.reason ?? 'site_changed' } }; return; }
            heartbeat = setInterval(() => {
              void browser.tabs.get(tabId).then(async tab => {
                if (tab.url !== target.address || !(await ping(target))?.ok) throw Error();
              }).catch(() => enqueue({ type: 'refused', data: { reason: 'wrong_session' } }));
            }, 2_000);
            while (!signal.aborted) {
              const next = events.shift();
              if (!next) { await new Promise<void>(resolve => { wake = resolve; }); continue; }
              finished = terminal(next);
              yield next;
              if (finished) return;
            }
            yield { type: 'refused', data: { reason: 'stopped' } };
          } finally {
            clearInterval(heartbeat);
            signal.removeEventListener('abort', abort);
            following.delete(tabId);
            if (!finished) cancel(target, 'follow');
          }
        },
        async stop(target, record) {
          await ensurePage(target);
          const reply = await request<unknown>(target, { type: 'web-sessions:page', action: 'stop', binding: await options.binding(record) });
          return reply === 'stopped' || reply === 'nothing_running' ? reply : 'uncertain';
        },
      };
    },
  };
}
