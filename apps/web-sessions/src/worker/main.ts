import { browser } from '../browser.js';

browser.runtime.onInstalled.addListener(() => {
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

browser.alarms.onAlarm.addListener(({ name }) => {
  if (name !== 'p0-expiry') return;
  void navigator.locks.request('p0-sites', async () => {
    const { p0 } = await browser.storage.local.get('p0');
    if (!p0 || p0.expiresAt > Date.now()) return;
    await browser.permissions.remove({ origins: [p0.origin] });
    await browser.storage.local.remove('p0');
  });
});
