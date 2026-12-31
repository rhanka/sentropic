import type { SessionPage, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { browser } from '../browser.js';
import { providerFor, sessionPattern } from '../sites/addresses.js';
import { enabledSite } from '../sites/grants.js';
import { presetRecipe, teachingPath } from '../sites/presets.js';
import { matchesRecipePath, parseRecipe } from '../sites/recipe.js';
import type { createSessionStore } from '../store/db.js';
import type { createPageChannel } from './channel.js';
import { readRecipe } from './recipes.js';
import { samePage, type PageTarget } from './sites.js';

export type ConversationApproval = PageTarget & { firstQuestion?: string; firstQuestionKey?: string; addressless: boolean };
export type RelinkApproval = PageTarget & {
  firstQuestionKey: string; name: string; savedAnswer: string; tabAnswer: string;
};
export type RelinkPreview = RelinkApproval | { reason: 'relink_answer_missing' };
const opening = (answer: string) => answer.length > 140 ? answer.slice(0, 140).trimEnd() + '…' : answer;
export type SessionName = Pick<SessionRecord, 'name' | 'account' | 'accountKind'>;

function conversationPattern(address: string) {
  const pattern = sessionPattern(address);
  if (!pattern) return;
  const { searchParams, hash } = new URL(address);
  const credentials = /^(?:access[-_]?token|id[-_]?token|refresh[-_]?token|token|code|client[-_]?secret|password|assertion|api[-_]?key|sig|signature)$/i;
  const fragment = new URLSearchParams(hash.slice(1).split('?').at(-1));
  if (![...searchParams.keys(), ...fragment.keys()].some(key => credentials.test(key))) return pattern;
}

export function webSessions(channel: ReturnType<typeof createPageChannel>, store: ReturnType<typeof createSessionStore>) {
  async function recipeBinding(address: string, sessionId: string) {
    const pattern = conversationPattern(address);
    if (!pattern || !await enabledSite(pattern)) throw Error('site_off');
    const provider = providerFor(address)!;
    const { pathname } = new URL(address);
    if (!teachingPath(provider, pathname)) throw Error(sessionId ? 'wrong_session' : 'conversation_address');
    const saved = await readRecipe(pattern);
    if (saved) {
      const recipe = parseRecipe(saved.source);
      if (recipe.provider === provider && (matchesRecipePath(recipe, pathname)
        || (saved.taught && provider === 'copilot-web' && recipe.path === '/'))) {
        return { address, sessionId, recipe: saved.source, taught: saved.taught };
      }
    }
    const preset = presetRecipe(provider, pathname);
    if (preset) return { address, sessionId, recipe: JSON.stringify(preset), taught: false };
    throw Error(saved ? 'site_changed' : 'show_plugin');
  }
  async function identify(target: PageTarget): Promise<ConversationApproval> {
    const binding = await recipeBinding(target.address, '');
    const addressless = !parseRecipe(binding.recipe).path.includes('<id>');
    const reply = await channel.command<{ firstQuestion?: string; firstQuestionKey?: string; reason?: string }>(
      target, { type: 'web-sessions:page', action: 'identify', binding });
    if (reply.reason) throw Error(reply.reason);
    if (addressless && (!reply.firstQuestion || !reply.firstQuestionKey)) throw Error('first_question');
    return { ...target, addressless, firstQuestion: reply.firstQuestion, firstQuestionKey: reply.firstQuestionKey };
  }
  async function activeTarget(tabId: number) {
    const tab = await browser.tabs.get(tabId);
    if (!tab.active || tab.discarded || !tab.url) throw Error('not_open');
    if (!conversationPattern(tab.url)) throw Error('site_off');
    return channel.targetForTab(tabId, tab.url);
  }

  async function previewRelink(id: string, tabId: number): Promise<RelinkPreview> {
    const row = await store.get(id);
    const target = await activeTarget(tabId);
    const pattern = conversationPattern(target.address);
    if (!row?.firstQuestion || conversationPattern(row.record.address) !== pattern) throw Error('wrong_session');
    const current = await identify(target);
    if (!current.addressless || current.firstQuestion !== row.firstQuestion || !current.firstQuestionKey) throw Error('wrong_session');
    for (const saved of await store.list()) {
      if (saved.id !== id && sessionPattern(saved.address) === pattern
        && (await store.get(saved.id))?.firstQuestion === row.firstQuestion) throw Error('relink_duplicate');
    }
    const others = (await browser.tabs.query({})).filter(tab =>
      !tab.discarded && tab.id !== undefined && tab.id !== tabId && tab.url && sessionPattern(tab.url) === pattern);
    for (const tab of others) {
      if (tab.url === target.address) throw Error('ambiguous');
      const other = await channel.targetForTab(tab.id!, tab.url!).then(identify).catch(() => undefined);
      if (!other) throw Error('relink_tab_unknown');
      if (other?.addressless && other.firstQuestion === row.firstQuestion) throw Error('ambiguous');
    }
    const verified = await identify(await activeTarget(tabId));
    if (!samePage(target, verified) || verified.firstQuestionKey !== current.firstQuestionKey
      || verified.firstQuestion !== current.firstQuestion) throw Error('wrong_session');
    const saved = row.page?.turns.filter(turn => turn.role === 'assistant' && turn.text).at(-1)?.text;
    const binding = { ...await recipeBinding(target.address, id), firstQuestion: current.firstQuestion,
      firstQuestionKey: current.firstQuestionKey };
    const page = await channel.command<SessionPage>(
      target, { type: 'web-sessions:page', action: 'read', binding });
    const answers = page.turns?.filter(turn => turn.role === 'assistant' && turn.text) ?? [];
    if (!saved || !answers.some(turn => turn.text === saved)) return { reason: 'relink_answer_missing' };
    return { ...target, firstQuestionKey: current.firstQuestionKey, name: row.record.name,
      savedAnswer: opening(saved), tabAnswer: opening(answers.at(-1)!.text) };
  }

  return {
    target: activeTarget,
    async bindingLost(id: string) {
      const row = await store.get(id);
      if (!row?.firstQuestion) return false;
      let target = await channel.locate(row.record);
      if (target === 'not_open') {
        const active = (await browser.tabs.query({ currentWindow: true })).find(tab => tab.active);
        if (active?.id === undefined || conversationPattern(active.url ?? '') !== conversationPattern(row.record.address)) return false;
        target = await activeTarget(active.id);
      }
      if (typeof target === 'string') return false;
      const current = await identify(target);
      return current.addressless && current.firstQuestion === row.firstQuestion && current.firstQuestionKey !== row.firstQuestionKey;
    },
    previewRelink,
    rebind: (id: string, approval: RelinkApproval) => navigator.locks.request('web-sessions:add', async () => {
      const fresh = await previewRelink(id, approval.tabId);
      if ('reason' in fresh) throw Error(fresh.reason);
      if (!samePage(fresh, approval) || fresh.firstQuestionKey !== approval.firstQuestionKey
        || fresh.name !== approval.name || fresh.savedAnswer !== approval.savedAnswer || fresh.tabAnswer !== approval.tabAnswer) throw Error('wrong_session');
      return store.rebind(id, fresh.address, fresh.firstQuestionKey);
    }),
    async remove(id: string) {
      await navigator.locks.request('web-sessions:add', () => store.remove(id));
    },
    identify,
    async add(approval: ConversationApproval, fields: SessionName): Promise<SessionRecord> {
      const name = fields.name.trim();
      const account = fields.account.trim();
      if (!name || name.length > 80 || !account || account.length > 80
        || !['work', 'personal'].includes(fields.accountKind)) throw Error('session_name');
      return navigator.locks.request('web-sessions:add', async () => {
        const target = await channel.locate(approval);
        if (typeof target === 'string') throw Error(target);
        if (!samePage(target, approval)) throw Error('wrong_session');
        const fresh = await identify(target);
        const current = await channel.targetForTab(target.tabId, target.address);
        if (!samePage(target, current) || fresh.addressless !== approval.addressless
          || fresh.firstQuestion !== approval.firstQuestion || fresh.firstQuestionKey !== approval.firstQuestionKey) throw Error('wrong_session');
        const provider = providerFor(target.address)!;
        for (const saved of await store.list()) {
          if (saved.address !== target.address || saved.provider !== provider) continue;
          const row = await store.get(saved.id);
          if (row && row.firstQuestion === fresh.firstQuestion) {
            if (fresh.addressless && row.firstQuestionKey !== fresh.firstQuestionKey) throw Error('first_question_bound');
            return row.record;
          }
        }
        const record: SessionRecord = { id: crypto.randomUUID(), provider, address: target.address,
          title: name, name, account, accountKind: fields.accountKind, presence: 'bound', activity: 'unknown',
          partial: true, addedAt: new Date().toISOString() };
        await store.add(record, fresh.firstQuestion, fresh.firstQuestionKey);
        return record;
      });
    },
    options: {
      async binding(record: SessionRecord) {
        const row = await store.get(record.id);
        if (!row) throw Error('not_open');
        return { ...await recipeBinding(record.address, record.id),
          firstQuestion: row.firstQuestion, firstQuestionKey: row.firstQuestionKey };
      },
      async start(): Promise<SessionRecord> { throw Error('unsupported'); },
    },
  };
}
