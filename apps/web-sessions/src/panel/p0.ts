import { browser, siteLeaseMs } from '../browser.js';
import { pageStructure } from '../page/structure.js';
import { siteByHost, sitePattern } from '../sites/addresses.js';
import { text } from './text.js';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const toggle = get<HTMLButtonElement>('toggle');
const capture = get<HTMLButtonElement>('capture');
const save = get<HTMLButtonElement>('save');
const preview = get<HTMLTextAreaElement>('preview');
const confirmed = get<HTMLInputElement>('confirmed');
const status = get('status');
const help = get('help');
const origins = Object.keys(siteByHost).map(host => `https://${host}`);
const stages = ['waiting', 'answering', 'finished'] as const;
let origin: string | undefined;
let candidate: string | undefined;
let tabId: number | undefined;
let started = 0;
const snapshots: { stage: typeof stages[number]; elapsedMs: number; page: NonNullable<ReturnType<typeof pageStructure>> }[] = [];

async function refresh() {
  const { p0 } = await browser.storage.local.get('p0');
  origin = p0 && p0.expiresAt > Date.now() && await browser.permissions.contains({ origins: [p0.origin] }) ? p0.origin : undefined;
  const active = (await browser.tabs.query({ currentWindow: true })).find(tab => tab.active);
  candidate = sitePattern(active?.url);
  status.textContent = origin ? text.on : text.off;
  get('address').textContent = (origin ?? candidate)?.slice(0, -2) ?? '';
  help.textContent = origin || candidate ? '' : text.open;
  toggle.hidden = !origin && !candidate;
  toggle.textContent = origin ? text.disable : text.enable;
  capture.hidden = !origin;
  capture.textContent = text.start;
}

function resetCapture() {
  snapshots.length = 0;
  tabId = undefined;
  preview.value = '';
  confirmed.checked = false;
  save.disabled = true;
  get('review').hidden = true;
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
    await navigator.locks.request('p0-sites', async () => {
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
    const grant = (await browser.storage.local.get('p0')).p0;
    if (!origin || grant?.origin !== origin || grant.expiresAt <= Date.now()) throw Error();
    const stage = stages[snapshots.length];
    if (stage === 'waiting') {
      const tabs = (await browser.tabs.query({ currentWindow: true })).filter(tab => sitePattern(tab.url) === origin);
      tabId = tabs.find(tab => tab.active)?.id ?? (tabs.length === 1 ? tabs[0].id : undefined);
      started = performance.now();
    }
    if (tabId === undefined || !await browser.permissions.contains({ origins: [origin] })) throw Error();
    const [injection] = await browser.scripting.executeScript({ target: { tabId, frameIds: [0] },
      func: pageStructure, args: [origin.slice(0, -2), origins] });
    if (!injection?.result) throw Error();
    snapshots.push({ stage, elapsedMs: Math.round(performance.now() - started), page: injection.result });
    capture.textContent = stage === 'waiting' ? text.answering : stage === 'answering' ? text.finished : text.start;
    help.textContent = stage === 'waiting' ? text.prompt : stage === 'answering' ? text.wait : '';
    if (stage === 'finished') {
      preview.value = JSON.stringify({ version: 1, site: origin.slice(0, -2), snapshots }, null, 2);
      get('review').hidden = false;
    }
  } catch {
    resetCapture();
    capture.textContent = text.start;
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
save.textContent = text.save;
void refresh().catch(() => { status.textContent = text.unavailable; });
const refreshCandidate = () => {
  if (!origin && !toggle.disabled) void refresh().catch(() => { status.textContent = text.unavailable; });
};
browser.tabs.onActivated.addListener(refreshCandidate);
browser.tabs.onUpdated.addListener(refreshCandidate);
