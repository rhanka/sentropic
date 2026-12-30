import { browser, type MessageSender } from '../browser.js';
import { siteByHost, sitePattern } from '../sites/addresses.js';

const script = 'web-sessions-page';
const copilotPatterns = new Set(Object.entries(siteByHost).filter(([, provider]) => provider === 'copilot-web')
  .map(([host]) => `https://${host}/*`));

export type PageTarget = { tabId: number; address: string; documentId: string };
export const samePage = (a: PageTarget, b: PageTarget) => a.tabId === b.tabId && a.documentId === b.documentId && a.address === b.address;

export async function enabledSite(): Promise<string | undefined> {
  const { p0 } = await browser.storage.local.get('p0');
  if (!p0 || p0.expiresAt <= Date.now() || !copilotPatterns.has(p0.origin)) return;
  if (await browser.permissions.contains({ origins: [p0.origin] })) return p0.origin;
}

export function authorizedPage(sender: MessageSender, extensionId: string, site?: string): PageTarget | undefined {
  const { id, frameId, origin, url, tab, documentId } = sender;
  if (id !== extensionId || frameId !== 0 || tab?.id === undefined || !documentId || !url || !site) return;
  if (tab.url !== url || sitePattern(url) !== site || `${origin}/*` !== site) return;
  return { tabId: tab.id, address: url, documentId };
}

export function synchronizeSite() {
  return navigator.locks.request('p0-sites', async () => {
    const ids = [script];
    const [registered] = await browser.scripting.getRegisteredContentScripts({ ids });
    const pattern = await enabledSite();
    if (registered?.matches[0] === pattern) return;
    if (registered) await browser.scripting.unregisterContentScripts({ ids });
    if (pattern) await browser.scripting.registerContentScripts([{
      id: script, matches: [pattern], js: ['page.js'], allFrames: false, persistAcrossSessions: false,
    }]);
  });
}
