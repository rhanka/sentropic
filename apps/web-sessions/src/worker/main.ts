import './p0.js';
import type { SendRequest, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { createSessionMesh } from '../../../../packages/llm-mesh/src/sessions/mesh.js';
import { browser } from '../browser.js';
import { text } from '../panel/text.js';
import { enabledSites, expireGrants, grantAlarm } from '../sites/grants.js';
import { sessionSites, siteByHost, siteNames } from '../sites/addresses.js';
import { createSessionStore } from '../store/db.js';
import { createPageComments } from '../store/comments.js';
import { createPageChannel, type PagePortOptions } from './channel.js';
import { createDrive } from './drive.js';
import { createFollowWorker } from './follow.js';
import { webSessions } from './sessions.js';
import { attachPanel } from './panel.js';
import { createBrowserProvider } from './provider.js';
import { createTeaching } from './recipes.js';
import { authorizedPage, synchronizeSite } from './sites.js';

const retentionAlarm = 'session-retention';
const store = createSessionStore();
const channel = createPageChannel();
const teaching = createTeaching(channel);
const sync = () => {
  void enabledSites().catch(() => []).then(patterns => {
    channel.revokeOutside(patterns);
    return follows.revokeOutside(patterns);
  }).catch(() => {});
  void synchronizeSite().catch(() => { /* Missing grants leave the page disabled. */ });
};
const purge = () => {
  void Promise.all([store.purge(), createPageComments().purge(), drive.purge()]).catch(() => { /* The next alarm retries. */ });
};

function maySend(record: SessionRecord, request: SendRequest): Promise<boolean> {
  return drive.maySend(record, request);
}
export function createWorkerProvider(descriptor: Parameters<typeof createBrowserProvider>[0]['descriptor'], options: PagePortOptions) {
  return createBrowserProvider({ descriptor, store, port: channel.port(options, follows.follow), maySend,
    maxChars: descriptor.id === 'chatgpt-web' ? 200_000 : 30_000 });
}

const sessions = webSessions(channel, store);
const follows = createFollowWorker(store, channel, sessions.options.binding, {
  rules: id => drive.rules(id),
  complete: (...args) => drive.complete(...args),
  failed: (...args) => drive.failed(...args),
});
const providers = sessionSites.map(id => createWorkerProvider({ id, label: siteNames[id],
  origins: Object.entries(siteByHost).filter(([, site]) => site === id).map(([host]) => `https://${host}`),
  caps: { read: true, send: true, follow: true, stop: true, resume: true, attach: 'owner', model: 'displayed' },
}, sessions.options));
const mesh = createSessionMesh({ providers, rules: () => [] });
const drive = createDrive(store, follows.background, async (target, request, signal) => {
  const provider = providers.find(candidate => candidate.descriptor.id === target.provider);
  if (!provider) return { inputId: request.inputId, disposition: 'refused', reason: 'not_open' };
  return provider.send(target.id, request, signal);
}, async (id, watchId) => {
  const row = await store.get(id);
  if (!row) return false;
  const target = await channel.locate(row.record);
  if (typeof target === 'string') return false;
  const binding = await sessions.options.binding(row.record);
  const reply = await channel.command<{ unchanged?: boolean }>(target,
    { type: 'web-sessions:page', action: 'verify-completion', binding, watchId });
  return reply.unchanged === true;
});
attachPanel(mesh, sessions, store, teaching, drive, () => text.p1.teachingLabels, follows);
browser.tabs.onRemoved.addListener(id => { void follows.tabClosed(id).catch(() => {}); });
browser.tabs.onUpdated.addListener((id, change, tab) => {
  if ('url' in change || 'discarded' in change || change.status === 'loading') {
    void follows.tabChanged(id, tab.url, tab.discarded, change.status === 'loading').catch(() => {});
  }
});

browser.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== browser.runtime.id || sender.frameId !== 0 || typeof message !== 'object' || !message
    || !('type' in message) || !['web-sessions:page-ready', 'web-sessions:pressing', 'web-sessions:session-event',
      'web-sessions:teach-result'].includes(String(message.type))) return;
  void (async () => {
    const target = authorizedPage(sender, browser.runtime.id, await enabledSites());
    if (!target || (await browser.tabs.get(target.tabId)).url !== target.address) return false;
    const payload = message as Record<string, unknown>;
    if (payload.type === 'web-sessions:session-event') return follows.receive(payload, target);
    return payload.type === 'web-sessions:teach-result' ? teaching.receive(payload, target) : channel.receive(payload, target);
  })().then(allowed => reply({ allowed }), () => reply({}));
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
