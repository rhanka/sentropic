import { browser } from '../browser.js';
import { siteByHost, sitePattern } from '../sites/addresses.js';
import { pageStructure } from './structure.js';

const origins = Object.keys(siteByHost).map(host => `https://${host}`);
const panel = `chrome-extension://${browser.runtime.id}/panel.html`;
async function granted() {
  const pattern = sitePattern(location.href);
  if (!pattern) return 0;
  const { grants } = await browser.storage.local.get('grants');
  if (grants) return grants[pattern] ?? 0;
  const { p0 } = await browser.storage.local.get('p0');
  return p0?.origin === pattern ? p0.expiresAt : 0;
}
const instance = globalThis as typeof globalThis & { webSessionsStructureReady?: boolean };
if (window.top === window && !instance.webSessionsStructureReady) {
  instance.webSessionsStructureReady = true;
  browser.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== browser.runtime.id || sender.url !== panel || typeof message !== 'object' || !message
      || !('type' in message) || message.type !== 'web-sessions:structure' || !('origin' in message)
      || message.origin !== location.origin || Object.keys(message).length !== 2) return;
    void granted().then(until => until > Date.now() && location.origin === message.origin
      ? pageStructure(location.origin, origins) : null).then(reply, () => reply(null));
    return true;
  });
}
