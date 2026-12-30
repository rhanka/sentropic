import './p0.js';
import { browser } from '../browser.js';
import { text } from '../panel/text.js';
import { enabledSites, expireGrants, grantAlarm } from '../sites/grants.js';
import { createSessionStore } from '../store/db.js';
import { createPageChannel, type PagePortOptions } from './channel.js';
import { copilot, copilotSessions } from './copilot.js';
import { attachPanel } from './panel.js';
import { createBrowserProvider } from './provider.js';
import { createTeaching } from './recipes.js';
import { authorizedPage, synchronizeSite } from './sites.js';

const retentionAlarm = 'session-retention';
const store = createSessionStore();
const channel = createPageChannel();
const teaching = createTeaching(channel);
const sync = () => {
  void enabledSites().then(channel.revokeOutside, () => channel.revokeOutside());
  void synchronizeSite().catch(() => { /* Missing grants leave the page disabled. */ });
};
const purge = () => { void store.purge().catch(() => { /* The next alarm retries. */ }); };

export function createWorkerProvider(descriptor: Parameters<typeof createBrowserProvider>[0]['descriptor'], options: PagePortOptions) {
  return createBrowserProvider({ descriptor, store, port: channel.port(options) });
}

const sessions = copilotSessions(channel, store);
attachPanel(createWorkerProvider(copilot, sessions.options), sessions, store, teaching, () => text.p1.teachingLabels);

browser.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== browser.runtime.id || sender.frameId !== 0 || typeof message !== 'object' || !message
    || !('type' in message) || !['web-sessions:page-ready', 'web-sessions:pressing', 'web-sessions:session-event',
      'web-sessions:teach-result'].includes(String(message.type))) return;
  void (async () => {
    const target = authorizedPage(sender, browser.runtime.id, await enabledSites());
    if (!target || (await browser.tabs.get(target.tabId)).url !== target.address) return false;
    const payload = message as Record<string, unknown>;
    return payload.type === 'web-sessions:teach-result' ? teaching.receive(payload, target) : channel.receive(payload, target);
  })().then(allowed => reply({ allowed }), () => reply({ allowed: false }));
  return true;
});

function restore() {
  sync();
  purge();
  void expireGrants().catch(() => { /* The grant check still enforces expiry. */ });
  void browser.alarms.create(retentionAlarm, { periodInMinutes: 24 * 60 });
}

browser.runtime.onInstalled.addListener(restore);
browser.runtime.onStartup.addListener(restore);
browser.storage.onChanged.addListener((changes, area) => { if (area === 'local' && ('p0' in changes || 'grants' in changes)) sync(); });
browser.permissions.onRemoved.addListener(sync);
browser.alarms.onAlarm.addListener(({ name }) => {
  if (name === retentionAlarm) purge();
  if (name === grantAlarm) void expireGrants().catch(sync);
});
