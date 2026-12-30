import { browser, siteLeaseMs } from '../browser.js';
import type { pageStructure } from '../page/structure.js';
import { providerFor, sessionPattern, siteNames, sitePattern } from '../sites/addresses.js';
import { enabledSites, setSiteGrant } from '../sites/grants.js';
import { text } from './text.js';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const toggle = get<HTMLButtonElement>('toggle');
const capture = get<HTMLButtonElement>('capture');
const save = get<HTMLButtonElement>('save');
const preview = get<HTMLTextAreaElement>('preview');
const confirmed = get<HTMLInputElement>('confirmed');
const status = get('status');
const help = get('help');
const stages = ['waiting', 'answering', 'finished'] as const;
declare const __WEB_SESSIONS_P1__: boolean;
const supported = __WEB_SESSIONS_P1__ ? sessionPattern : sitePattern;
const labels = __WEB_SESSIONS_P1__
  ? { start: text.p1.structure, answering: text.p1.captureAnswer, finished: text.p1.captureEnd, save: text.p1.saveJson }
  : text;
let origin: string | undefined;
let candidate: string | undefined;
let tabId: number | undefined;
let started = 0;
const snapshots: { stage: typeof stages[number]; elapsedMs: number; page: NonNullable<ReturnType<typeof pageStructure>> }[] = [];

async function refresh() {
  const active = (await browser.tabs.query({ currentWindow: true })).find(tab => tab.active);
  candidate = supported(active?.url);
  if (__WEB_SESSIONS_P1__) {
    const patterns = await enabledSites();
    if (origin !== candidate) resetCapture();
    origin = candidate && patterns.includes(candidate) ? candidate : undefined;
    status.textContent = origin ? text.on : patterns.length ? '' : text.off;
  } else {
    const { p0 } = await browser.storage.local.get('p0');
    origin = p0 && p0.expiresAt > Date.now() && await browser.permissions.contains({ origins: [p0.origin] }) ? p0.origin : undefined;
    status.textContent = origin ? text.on : text.off;
  }
  const selected = (origin ?? candidate)?.slice(0, -2);
  const unknown = active?.url?.startsWith('https://') ? new URL(active.url).origin : '';
  get('address').textContent = selected ?? unknown;
  help.textContent = origin || candidate ? '' : text.open;
  toggle.hidden = !origin && !candidate;
  const provider = providerFor(active?.url);
  toggle.textContent = origin ? text.disable : __WEB_SESSIONS_P1__ && provider ? `${text.p1.activate} ${siteNames[provider]}` : text.enable;
  capture.hidden = !origin;
  if (!snapshots.length || snapshots.length === stages.length) capture.textContent = labels.start;
}

function resetCapture() {
  snapshots.length = 0;
  tabId = undefined;
  preview.value = '';
  confirmed.checked = false;
  save.disabled = true;
  get('review').hidden = true;
}

async function captureDocument(id: number, expected: string) {
  const [frame] = await browser.scripting.executeScript({ target: { tabId: id, frameIds: [0] }, func: () => location.origin, args: [] });
  const documentId = frame?.documentId;
  if (!documentId || frame.result !== expected) return null;
  const read = () => browser.tabs.sendMessage<ReturnType<typeof pageStructure>>(id,
    { type: 'web-sessions:structure', origin: expected }, { documentId });
  // Another script of the extension can already listen in this page: no answer also means that this one is missing.
  const present = await read().catch(() => null);
  if (present) return present;
  await browser.scripting.executeScript({ target: { tabId: id, documentIds: [documentId] }, files: ['structure.js'] });
  return read();
}

toggle.onclick = async () => {
  toggle.disabled = true;
  capture.disabled = true;
  try {
    const requested = origin ? undefined : candidate;
    if (requested && !await browser.permissions.request({ origins: [requested] })) {
      help.textContent = text.denied;
      return;
    }
    if (__WEB_SESSIONS_P1__ && (requested || origin)) await setSiteGrant((requested ?? origin)!, !!requested);
    else await navigator.locks.request('p0-sites', async () => {
      const previous = (await browser.storage.local.get('p0')).p0;
      if (previous && previous.origin !== requested) await browser.permissions.remove({ origins: [previous.origin] });
      if (!requested) await browser.storage.local.remove('p0');
      else {
        const expiresAt = Date.now() + siteLeaseMs;
        await browser.storage.local.set({ p0: { origin: requested, expiresAt } });
        await browser.alarms.create('p0-expiry', { when: expiresAt });
      }
    });
    resetCapture();
    await refresh();
  } catch { help.textContent = text.denied; }
  finally { toggle.disabled = false; capture.disabled = false; }
};

capture.onclick = async () => {
  capture.disabled = true;
  toggle.disabled = true;
  try {
    if (snapshots.length === stages.length) resetCapture();
    const granted = origin;
    if (!granted) throw Error();
    if (__WEB_SESSIONS_P1__) {
      if (!(await enabledSites()).includes(granted)) throw Error();
    } else {
      const grant = (await browser.storage.local.get('p0')).p0;
      if (grant?.origin !== granted || grant.expiresAt <= Date.now()) throw Error();
    }
    const stage = stages[snapshots.length];
    if (stage === 'waiting') {
      const tabs = (await browser.tabs.query({ currentWindow: true })).filter(tab => sitePattern(tab.url) === granted);
      tabId = tabs.find(tab => tab.active)?.id ?? (tabs.length === 1 ? tabs[0].id : undefined);
      started = performance.now();
    }
    if (tabId === undefined || !await browser.permissions.contains({ origins: [granted] })) throw Error();
    if (__WEB_SESSIONS_P1__ && supported((await browser.tabs.get(tabId)).url) !== granted) throw Error();
    const page = await captureDocument(tabId, granted.slice(0, -2));
    if (!page || origin !== granted) throw Error();
    snapshots.push({ stage, elapsedMs: Math.round(performance.now() - started), page });
    capture.textContent = stage === 'waiting' ? labels.answering : stage === 'answering' ? labels.finished : labels.start;
    help.textContent = stage === 'waiting' ? text.prompt : stage === 'answering' ? text.wait : '';
    if (stage === 'finished') {
      preview.value = JSON.stringify({ version: 1, site: origin.slice(0, -2), snapshots }, null, 2);
      get('review').hidden = false;
    }
  } catch {
    resetCapture();
    capture.textContent = labels.start;
    help.textContent = text.unavailable;
  } finally { capture.disabled = false; toggle.disabled = false; }
};

confirmed.onchange = () => { save.disabled = !confirmed.checked; };
save.onclick = () => {
  if (!confirmed.checked || !preview.value) return;
  const url = URL.createObjectURL(new Blob([preview.value], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'sessions-ia-structure.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
get('version').textContent = browser.runtime.getManifest().version;
get('previewLabel').textContent = text.preview;
get('confirmedLabel').textContent = text.reviewed;
save.textContent = labels.save;
void refresh().catch(() => { status.textContent = text.unavailable; });
const refreshCandidate = () => {
  if ((!origin || __WEB_SESSIONS_P1__) && !toggle.disabled) void refresh().catch(() => { status.textContent = text.unavailable; });
};
browser.tabs.onActivated.addListener(refreshCandidate);
browser.tabs.onUpdated.addListener(refreshCandidate);
if (__WEB_SESSIONS_P1__) browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('grants' in changes || 'p0' in changes)) refreshCandidate();
});
