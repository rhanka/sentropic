import { browser, siteLeaseMs } from '../browser.js';
import { sessionPattern } from './addresses.js';

export const grantAlarm = 'web-sessions:grants';

async function grants() {
  const { p0 } = await browser.storage.local.get('p0');
  const { grants } = await browser.storage.local.get('grants');
  return { ...(p0 && { [p0.origin]: p0.expiresAt }), ...grants };
}

export async function enabledSites() {
  const active = await Promise.all(Object.entries(await grants()).map(async ([pattern, expiresAt]) =>
    expiresAt > Date.now() && sessionPattern(pattern) === pattern
    && await browser.permissions.contains({ origins: [pattern] }) ? pattern : undefined));
  return active.filter((pattern): pattern is string => !!pattern).sort();
}

export async function enabledSite(pattern: string) {
  return (await enabledSites()).includes(pattern);
}

async function save(next: Record<string, number>) {
  await browser.storage.local.set({ grants: next });
  await browser.storage.local.remove('p0');
  const expiry = Math.min(...Object.values(next));
  if (Number.isFinite(expiry)) await browser.alarms.create(grantAlarm, { when: expiry });
}

export function setSiteGrant(pattern: string, enabled: boolean) {
  if (sessionPattern(pattern) !== pattern) throw Error('site_off');
  return navigator.locks.request('p0-sites', async () => {
    const next = await grants();
    if (enabled) next[pattern] = Date.now() + siteLeaseMs;
    else {
      await browser.permissions.remove({ origins: [pattern] });
      delete next[pattern];
    }
    await save(next);
  });
}

export function expireGrants() {
  return navigator.locks.request('p0-sites', async () => {
    const current = await grants();
    const next: Record<string, number> = {};
    for (const [pattern, expiry] of Object.entries(current)) {
      if (sessionPattern(pattern) !== pattern) continue;
      if (expiry > Date.now()) next[pattern] = expiry;
      else await browser.permissions.remove({ origins: [pattern] });
    }
    if (Object.keys(current).length) await save(next);
  });
}
