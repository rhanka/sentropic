import { browser, type SavedRecipe } from '../browser.js';
import type { TeachLabels } from '../page/teach.js';
import { providerFor, sessionPattern } from '../sites/addresses.js';
import { enabledSite } from '../sites/grants.js';
import { presetRecipe, teachingPath } from '../sites/presets.js';
import { parseRecipe } from '../sites/recipe.js';
import type { createPageChannel } from './channel.js';
import { samePage, type PageTarget } from './sites.js';

export async function readRecipe(pattern: string): Promise<SavedRecipe | undefined> {
  const { recipes } = await browser.storage.local.get('recipes');
  return recipes?.[pattern];
}

async function saveRecipe(pattern: string, saved: SavedRecipe) {
  if (sessionPattern(pattern) !== pattern || parseRecipe(saved.source).provider !== providerFor(pattern)) throw Error('invalid_recipe');
  await navigator.locks.request('p0-sites', async () => {
    if (!await enabledSite(pattern)) throw Error('site_off');
    const { recipes } = await browser.storage.local.get('recipes');
    await browser.storage.local.set({ recipes: { ...recipes, [pattern]: saved } });
  });
}

export async function installRecipe(pattern: string, source: string) {
  await saveRecipe(pattern, { source, taught: false });
}

export function createTeaching(channel: ReturnType<typeof createPageChannel>) {
  const lock = <T>(operation: () => Promise<T>) => navigator.locks.request('web-sessions:teaching', operation);
  return {
    start: (target: PageTarget, labels: TeachLabels) => lock(async () => {
      const provider = providerFor(target.address);
      if (!provider) throw Error('wrong_session');
      if (!teachingPath(provider, new URL(target.address).pathname)) throw Error('conversation_address');
      const { teaching } = await browser.storage.session.get('teaching');
      if (teaching && teaching.expiresAt > Date.now() && samePage(teaching, target)) throw Error('busy');
      const id = crypto.randomUUID();
      const expiresAt = Date.now() + 5 * 60_000;
      await browser.storage.session.set({ teaching: { ...target, id, expiresAt } });
      try {
        const reply = await channel.command<{ ok?: boolean; reason?: string }>(target, {
          type: 'web-sessions:page', action: 'teach', address: target.address, requestId: id, expiresAt, labels,
        });
        if (!reply.ok) throw Error(reply.reason ?? 'site_changed');
      } catch (error) {
        await browser.storage.session.remove('teaching');
        throw error;
      }
    }),
    receive: (message: Record<string, unknown>, target: PageTarget) => lock(async () => {
      const { teaching } = await browser.storage.session.get('teaching');
      if (!teaching || teaching.expiresAt <= Date.now() || teaching.id !== message.requestId
        || message.address !== target.address || !samePage(teaching, target)) return false;
      try {
        if (!samePage(target, await channel.targetForTab(target.tabId, target.address))) return false;
        if (message.selectors == null) return true;
        const provider = providerFor(target.address);
        const pathname = new URL(target.address).pathname;
        const path = provider && teachingPath(provider, pathname);
        if (!provider || !path) return false;
        const preset = presetRecipe(provider, pathname);
        const draft = { v: 1, provider, revision: 1, path, selectors: message.selectors,
          labels: preset?.labels ?? {}, quietMs: preset?.quietMs ?? 45_000, maxChars: preset?.maxChars ?? 30_000 };
        const { selectors } = parseRecipe(JSON.stringify(draft));
        if (Object.keys(selectors).length !== 5 || new Set(Object.values(selectors)).size !== 5) return false;
        const source = JSON.stringify({ ...draft, selectors: { ...preset?.selectors, ...selectors } });
        const pattern = sessionPattern(target.address);
        if (!pattern) return false;
        await saveRecipe(pattern, { source, taught: true });
        return true;
      } catch { return false; }
      finally { await browser.storage.session.remove('teaching'); }
    }),
  };
}
