import './p0.js';
import { browser } from '../browser.js';
import { createSessionStore, retentionMs } from '../store/db.js';
import { authorizedPage, enabledSite, synchronizeSite } from './sites.js';

const retentionAlarm = 'session-retention';
const store = createSessionStore();
const sync = () => { void synchronizeSite().catch(() => { /* Missing grants leave the page disabled. */ }); };
const purge = () => { void store.purge().catch(() => { /* The next alarm retries. */ }); };

browser.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== browser.runtime.id || sender.frameId !== 0 || typeof message !== 'object' || !message
    || !('type' in message) || message.type !== 'web-sessions:page-ready' || Object.keys(message).length !== 1) return;
  void (async () => {
    const target = authorizedPage(sender, browser.runtime.id, await enabledSite());
    if (!target) return false;
    return (await browser.tabs.get(target.tabId)).url === target.address;
  })().then(allowed => reply({ allowed }), () => reply({ allowed: false }));
  return true;
});

function restore() {
  sync();
  purge();
  void browser.alarms.create(retentionAlarm, { periodInMinutes: retentionMs / (30 * 60_000) });
}

browser.runtime.onInstalled.addListener(restore);
browser.runtime.onStartup.addListener(restore);
browser.storage.onChanged.addListener((changes, area) => { if (area === 'local' && 'p0' in changes) sync(); });
browser.permissions.onRemoved.addListener(sync);
browser.alarms.onAlarm.addListener(({ name }) => { if (name === retentionAlarm) purge(); });
