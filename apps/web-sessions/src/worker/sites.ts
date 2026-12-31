import { browser, type MessageSender } from '../browser.js';
import { sessionPattern } from '../sites/addresses.js';
import { enabledSites } from '../sites/grants.js';

const script = 'web-sessions-page';

export type PageTarget = { tabId: number; address: string; documentId: string };
export const samePage = (a: PageTarget, b: PageTarget) => a.tabId === b.tabId && a.documentId === b.documentId && a.address === b.address;

export function authorizedPage(sender: MessageSender, extensionId: string, site?: string | readonly string[]): PageTarget | undefined {
  const { id, frameId, origin, url, tab, documentId } = sender;
  if (id !== extensionId || frameId !== 0 || tab?.id === undefined || !documentId || !url || !site) return;
  const pattern = sessionPattern(url);
  if (!pattern || tab.url !== url || `${origin}/*` !== pattern || !(typeof site === 'string' ? site === pattern : site.includes(pattern))) return;
  return { tabId: tab.id, address: url, documentId };
}

export function synchronizeSite() {
  return navigator.locks.request('p0-sites', async () => {
    const ids = [script];
    const [registered] = await browser.scripting.getRegisteredContentScripts({ ids });
    const matches = await enabledSites();
    if (registered && [...registered.matches].sort().join() === matches.join()) return;
    if (registered) await browser.scripting.unregisterContentScripts({ ids });
    if (matches.length) await browser.scripting.registerContentScripts([{
      id: script, matches, js: ['page.js'], allFrames: false, persistAcrossSessions: false,
    }]);
  });
}
