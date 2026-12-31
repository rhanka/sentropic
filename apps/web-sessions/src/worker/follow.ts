import type { SessionEvent, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { browser } from '../browser.js';
import { text } from '../panel/text.js';
import { sitePattern } from '../sites/addresses.js';
import type { createSessionStore } from '../store/db.js';
import type { createPageChannel, PagePortOptions } from './channel.js';
import { followRefusal } from './follow-errors.js';
import { saveFollowUpdate } from './follow-page.js';
import { followSubscriptions } from './follow-subscriptions.js';
import { samePage, type PageTarget } from './sites.js';

export type SavedFollow = {
  id: string; cursor: string; watchId: string; target: PageTarget; rules: string[]; expiresAt: number; finishing?: boolean;
};
type Update = { event?: SessionEvent; observed?: string; sessionId?: string; watchId?: string; address?: string };
type FollowHooks = {
  rules(id: string): Promise<string[]>;
  complete(follow: SavedFollow, turnKey: string, observed: string, signal: AbortSignal): Promise<void>;
  failed(follow: SavedFollow, reason: string): Promise<void>;
};
const sync = <T>(run: () => Promise<T>) => navigator.locks.request('web-sessions:follows', run);
const saved = async () => (await browser.storage.session.get('follows')).follows ?? [];
const write = (follows: SavedFollow[]) => browser.storage.session.set({ follows });

export function createFollowWorker(store: ReturnType<typeof createSessionStore>, channel: ReturnType<typeof createPageChannel>,
  binding: PagePortOptions['binding'], hooks: FollowHooks) {
  const { notify, subscribe } = followSubscriptions();
  const blocked = new Map<string | undefined, number>();
  const completing = new Map<string, { id: string; controller: AbortController }>();
  const stopping = (id: string) => blocked.has(undefined) || blocked.has(id);
  const cancel = ({ target, watchId }: SavedFollow) => channel.cancel(target, 'follow', watchId);

  async function start(record: SessionRecord, target: PageTarget, cursor: string, signal: AbortSignal) {
    return sync(async () => {
      const id = record.id;
      if (stopping(id) || signal.aborted) throw Error('stopped');
      const active = (await saved()).filter(follow => follow.expiresAt > Date.now());
      const current = active.find(follow => follow.id === id || follow.target.tabId === target.tabId);
      if (current && samePage(current.target, target)) {
        if (current.id !== id || current.cursor !== cursor || current.finishing) throw Error('busy');
        return;
      }
      if (current && current.id !== id) throw Error('busy');
      const pageBinding = await binding(record);
      const rules = await hooks.rules(id);
      if (stopping(id) || signal.aborted) throw Error('stopped');
      const follow = { id, target, cursor, watchId: crypto.randomUUID(), rules, expiresAt: Date.now() + 45 * 60_000 };
      await write([...active.filter(item => item !== current), follow]);
      if (current) await cancel(current);
      try {
        const reply = await channel.command<{ ok?: boolean; reason?: string }>(target,
          { type: 'web-sessions:page', action: 'follow', binding: pageBinding, cursor, watchId: follow.watchId, labels: text.strip });
        if (!reply?.ok) throw Error(reply?.reason ?? 'site_changed');
      } catch (error) {
        await write(active.filter(item => item !== current));
        throw error;
      }
    });
  }

  async function discard(matches: (follow: SavedFollow) => boolean, reason: string) {
    await sync(async () => {
      const all = await saved();
      const removed = all.filter(matches);
      if (removed.length) await write(all.filter(item => !matches(item)));
      for (const follow of removed) {
        await cancel(follow);
        notify(follow.id, followRefusal(reason));
        if (reason !== 'stopped') await hooks.failed(follow, reason);
      }
    });
  }

  async function receive(message: Update, target: PageTarget) {
    const event = message.event;
    if (!event || !['content_replace', 'done', 'refused'].includes(event.type) || message.address !== target.address) return false;
    const completed = await sync(async () => {
      const all = await saved();
      const follow = all.find(item => item.watchId === message.watchId && item.id === message.sessionId);
      if (!follow || follow.expiresAt < Date.now() || !samePage(follow.target, target) || stopping(follow.id)) return false;
      try {
        if (follow.finishing) {
          if (completing.has(follow.watchId)) return undefined;
          throw Error('rule_interrupted');
        }
        const update = await saveFollowUpdate(store, channel, binding, follow, event, message.observed);
        if (stopping(follow.id)) return false;
        const { answer, replacement, done, state } = update;
        if (replacement) notify(follow.id, replacement);
        if (!done) return true;
        const forward = update.forward && !!answer && follow.rules.length > 0;
        follow.finishing = forward;
        await write(forward ? all : all.filter(item => item !== follow));
        if (stopping(follow.id)) return false;
        notify(follow.id, done);
        if (forward && answer) {
          const controller = new AbortController();
          completing.set(follow.watchId, { id: follow.id, controller });
          return { follow, answer, controller };
        }
        if (state !== 'complete') await hooks.failed(follow, 'site_changed');
        return true;
      } catch (error) {
        const refusal = followRefusal(error);
        await write(all.filter(item => item !== follow));
        notify(follow.id, refusal);
        await hooks.failed(follow, refusal.data.detail);
        return true;
      }
    });
    if (!completed || completed === true) return completed;
    const { follow, answer, controller } = completed;
    try { await hooks.complete(follow, answer.key, answer.text, controller.signal); }
    finally {
      completing.delete(follow.watchId);
      await sync(async () => write((await saved()).filter(item => item.watchId !== follow.watchId)));
    }
    return true;
  }
  return {
    receive, stopping,
    async background(id: string, cursor: string, signal: AbortSignal) {
      if (stopping(id) || signal.aborted) throw Error('stopped');
      const row = await store.get(id);
      if (!row) throw Error('not_open');
      const target = await channel.locate(row.record);
      if (typeof target === 'string') throw Error(target);
      await start(row.record, target, cursor, signal);
    },
    follow(target: PageTarget, record: SessionRecord, cursor: string, signal: AbortSignal) {
      return subscribe(record.id, signal, () => start(record, target, cursor, signal));
    },
    async stop<T>(id: string | undefined, action: () => Promise<T>) {
      blocked.set(id, (blocked.get(id) ?? 0) + 1);
      for (const active of completing.values()) if (!id || active.id === id) active.controller.abort();
      try { await discard(follow => !id || follow.id === id, 'stopped'); return await action(); }
      finally {
        const left = blocked.get(id)! - 1;
        if (left) blocked.set(id, left);
        else blocked.delete(id);
      }
    },
    revokeOutside: (patterns: readonly string[]) =>
      discard(follow => !patterns.includes(sitePattern(follow.target.address) ?? ''), 'site_off'),
    tabClosed: (id: number) => discard(follow => follow.target.tabId === id, 'not_open'),
    tabChanged: (id: number, url?: string, discarded?: boolean, loading?: boolean) =>
      discard(follow => follow.target.tabId === id && (discarded === true || loading === true || (url !== undefined && url !== follow.target.address)),
        discarded ? 'not_open' : 'wrong_session'),
  };
}
