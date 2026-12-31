import { browser } from '../browser.js';
import { panelMessage, type PanelAction, type PanelReply } from './protocol.js';
import { text } from './text.js';

export class ActionRefused extends Error {}

export async function call<T = void>(action: PanelAction): Promise<T> {
  const reply = await browser.runtime.sendMessage<PanelReply<T> | undefined>({ ...action, type: panelMessage });
  if (!reply) throw Error('site_changed');
  if (!reply.ok) throw new ActionRefused(reply.reason);
  return reply.value;
}

export function reasonText(reason: unknown) {
  const code = reason instanceof Error ? reason.message : String(reason);
  const reasons: Record<string, string> = text.p1.refusals;
  return Object.hasOwn(reasons, code) ? reasons[code] : text.unavailable;
}

export async function activeTabId() {
  const tab = (await browser.tabs.query({ currentWindow: true })).find(tab => tab.active);
  if (tab?.id === undefined) throw Error('not_open');
  return tab.id;
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, content?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  return node;
}

export function label(caption: string, control: HTMLElement) {
  const node = element('label', caption);
  if (control instanceof HTMLSelectElement) control.setAttribute('aria-label', caption);
  node.append(control);
  return node;
}

export function button(caption: string, activate: () => void) {
  const control = element('button', caption);
  control.type = 'button';
  control.onclick = activate;
  return control;
}
