import { browser } from '../browser.js';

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
browser.alarms.onAlarm.addListener(({ name }) => { if (name === 'p0-expiry') checkExpiry(); });
