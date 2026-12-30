import { createSendJournal } from '../../../../packages/llm-mesh/src/sessions/send-state.js';
import type {
  Delivery, Refusal, SendRequest, SessionEvent, SessionPage, SessionProvider, SessionRecord,
} from '../../../../packages/llm-mesh/src/sessions/contract.js';
import type { createSessionStore } from '../store/db.js';
import { samePage, type PageTarget } from './sites.js';

export interface SessionPagePort {
  locate(record: SessionRecord): Promise<PageTarget | Refusal>;
  reopen(record: SessionRecord, signal: AbortSignal): Promise<void>;
  start(signal: AbortSignal): Promise<SessionRecord>;
  read(target: PageTarget, record: SessionRecord, before?: string): Promise<SessionPage>;
  send(target: PageTarget, record: SessionRecord, request: SendRequest, signal: AbortSignal,
    pressing: () => Promise<boolean>): Promise<Delivery>;
  follow(target: PageTarget, record: SessionRecord, cursor: string, signal: AbortSignal): AsyncIterable<SessionEvent>;
  stop(target: PageTarget, record: SessionRecord): ReturnType<SessionProvider['stop']>;
}
const signals = AbortSignal as typeof AbortSignal & { any(inputs: AbortSignal[]): AbortSignal };
function checked<T>(value: T | Refusal): T {
  if (typeof value === 'string') throw new Error(value);
  return value;
}
export function createBrowserProvider({ descriptor, store, port, maxChars = 30_000,
  maySend = async (_record, request) => request.origin.by !== 'rule' }: {
  descriptor: SessionProvider['descriptor']; store: Pick<ReturnType<typeof createSessionStore>, 'get' | 'list' | 'add' | 'savePage' | 'sendStates'>;
  port: SessionPagePort; maxChars?: number; maySend?: (record: SessionRecord, request: SendRequest) => Promise<boolean>;
}): SessionProvider {
  const sends = new Map<string, AbortController>();
  const follows = new Map<string, AbortController>();
  const belongs = (record: SessionRecord) => record.provider === descriptor.id && descriptor.origins.includes(new URL(record.address).origin);
  const recordFor = async (id: string) => {
    const row = await store.get(id);
    return row && belongs(row.record) ? row.record : undefined;
  };
  async function locate(record: SessionRecord): Promise<PageTarget | Refusal> {
    const target = await port.locate(record);
    return typeof target !== 'string' && target.address !== record.address ? 'wrong_session' : target;
  }
  async function readBound(record: SessionRecord, before?: string,
    completion?: { target: PageTarget; metadata?: Record<string, unknown> }) {
    const target = checked<PageTarget>(await locate(record));
    if (completion && !samePage(target, completion.target)) throw new Error('wrong_session');
    const page = await port.read(target, record, before);
    if (!samePage(target, checked<PageTarget>(await locate(record)))) throw new Error('wrong_session');
    const metadata = completion?.metadata;
    const state = metadata?.state === 'complete' ? 'complete' as const : 'doubtful' as const;
    if (before === undefined) await store.savePage(record.id, metadata ? {
      ...page, turns: page.turns.map(turn => turn.role === 'assistant' && turn.key === metadata.turnKey ? { ...turn, state } : turn),
    } : page);
    return page;
  }

  return {
    descriptor,
    list: async () => (await store.list()).filter(belongs),
    async open(target, signal) {
      signal.throwIfAborted();
      if ('start' in target) {
        if (target.start !== descriptor.id) throw new Error('site_off');
        const record = await port.start(signal);
        signal.throwIfAborted();
        if (!belongs(record)) throw new Error('wrong_session');
        checked<PageTarget>(await locate(record));
        await store.add(record);
        return record;
      }
      const record = await recordFor(target.id);
      if (!record) throw new Error('not_open');
      await port.reopen(record, signal);
      signal.throwIfAborted();
      checked<PageTarget>(await locate(record));
      return record;
    },
    async read(id, before) {
      const record = await recordFor(id);
      if (!record) throw new Error('not_open');
      return readBound(record, before);
    },
    async send(id, request, signal) {
      const { inputId } = request;
      const refused = (reason: Refusal): Delivery => ({ inputId, disposition: 'refused', reason });
      const uncertain: Delivery = { inputId, disposition: 'uncertain' };
      if (sends.has(id)) return refused('busy');
      const operation = new AbortController();
      const combined = signals.any([signal, operation.signal]);
      sends.set(id, operation);
      const journal = createSendJournal(store.sendStates(id, request));
      let prepared = false;
      let pressing = false;
      let askedToPress = false;
      let guardFailure: Refusal | undefined;
      try {
        const recorded = await journal.delivery(inputId);
        if (recorded) return recorded.disposition === 'uncertain' ? await journal.recover(inputId) ?? recorded : recorded;
        if (combined.aborted) return refused('stopped');
        if (!request.text.trim() || request.text.length > maxChars) return refused('too_long');
        const record = await recordFor(id);
        if (!record) return refused('not_open');
        if (!await maySend(record, request)) return refused('rule');
        const target = await locate(record);
        if (typeof target === 'string') return refused(target);
        prepared = await journal.prepare(inputId);
        if (!prepared) return await journal.delivery(inputId) ?? refused('busy');
        const observed = await port.send(target, record, request, combined, async () => {
          if (askedToPress) return false;
          askedToPress = true;
          const allowed = await maySend(record, request);
          const current = await locate(record);
          guardFailure = combined.aborted ? 'stopped' : typeof current === 'string' ? current
            : !samePage(current, target) ? 'wrong_session' : !allowed ? 'rule' : undefined;
          if (guardFailure) return false;
          pressing = await journal.beginPress(inputId);
          return pressing;
        });
        const delivery = pressing
          ? observed.inputId === inputId && observed.disposition === 'applied' ? observed : uncertain
          : refused(guardFailure ?? (observed.disposition === 'refused' ? observed.reason : 'site_changed'));
        return await journal.finish(delivery) ? delivery : await journal.delivery(inputId) ?? uncertain;
      } catch {
        const delivery = pressing ? uncertain : refused(guardFailure ?? (combined.aborted ? 'stopped' : 'site_changed'));
        if (!prepared) return delivery;
        return await journal.finish(delivery).then(saved => saved ? delivery : uncertain, () => uncertain);
      } finally { sends.delete(id); }
    },
    async *follow(id, cursor, signal) {
      const refused = (reason: Refusal): SessionEvent => ({ type: 'refused', data: { reason } });
      if (follows.has(id)) { yield refused('busy'); return; }
      const operation = new AbortController();
      const combined = signals.any([signal, operation.signal]);
      follows.set(id, operation);
      try {
        const record = await recordFor(id);
        if (!record) { yield refused('not_open'); return; }
        const target = await locate(record);
        if (typeof target === 'string') { yield refused(target); return; }
        for await (const event of port.follow(target, record, cursor, combined)) {
          if (combined.aborted) { yield refused('stopped'); return; }
          if (event.type === 'done') {
            try { yield event; }
            finally { await readBound(record, undefined, { target, metadata: event.data.metadata }).catch(() => {}); }
            return;
          }
          const current = await locate(record);
          if (combined.aborted) { yield refused('stopped'); return; }
          if (typeof current === 'string') { yield refused(current); return; }
          if (!samePage(target, current)) { yield refused('wrong_session'); return; }
          yield event;
          if (event.type === 'refused') return;
        }
      } catch { yield refused('site_changed'); }
      finally { operation.abort(); follows.delete(id); }
    },
    async stop(id) {
      sends.get(id)?.abort();
      follows.get(id)?.abort();
      try {
        const record = await recordFor(id);
        if (!record) return 'nothing_running';
        const target = await locate(record);
        return target === 'not_open' ? 'nothing_running' : await port.stop(checked<PageTarget>(target), record);
      } catch { return 'uncertain'; }
    },
    async resume(id, signal) { return readBound(await this.open({ id }, signal)); },
  };
}
