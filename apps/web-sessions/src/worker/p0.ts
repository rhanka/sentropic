import { browser } from '../browser.js';
import { copilotPattern, sitePattern } from '../sites/addresses.js';

declare const __WEB_SESSIONS_P1__: boolean;
const supported = __WEB_SESSIONS_P1__ ? copilotPattern : sitePattern;

function refreshStructureScript() {
  void navigator.locks.request('p0-sites', async () => {
    const id = 'web-sessions-structure';
    const { p0 } = await browser.storage.local.get('p0');
    const pattern = p0 && p0.expiresAt > Date.now() && supported(p0.origin.slice(0, -1)) === p0.origin
      && await browser.permissions.contains({ origins: [p0.origin] }) ? p0.origin : undefined;
    const [previous] = await browser.scripting.getRegisteredContentScripts({ ids: [id] });
    if (previous?.matches[0] === pattern) return;
    if (previous) await browser.scripting.unregisterContentScripts({ ids: [id] });
    if (pattern) await browser.scripting.registerContentScripts([{
      id, matches: [pattern], js: ['structure.js'], allFrames: false, persistAcrossSessions: false,
    }]);
  }).catch(() => { /* The explicit capture may still inject into the granted document. */ });
}

browser.runtime.onInstalled.addListener(() => {
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

function checkExpiry() {
  void navigator.locks.request('p0-sites', async () => {
    const { p0 } = await browser.storage.local.get('p0');
    if (!p0) return;
    if (p0.expiresAt > Date.now()) return browser.alarms.create('p0-expiry', { when: p0.expiresAt });
    await browser.permissions.remove({ origins: [p0.origin] });
    await browser.storage.local.remove('p0');
  }).catch(() => { /* The panel independently checks the grant and expiry. */ });
}

browser.runtime.onStartup.addListener(checkExpiry);
browser.runtime.onStartup.addListener(refreshStructureScript);
browser.storage.onChanged.addListener((changes, area) => { if (area === 'local' && 'p0' in changes) refreshStructureScript(); });
browser.permissions.onRemoved.addListener(refreshStructureScript);
browser.alarms.onAlarm.addListener(({ name }) => { if (name === 'p0-expiry') checkExpiry(); });
