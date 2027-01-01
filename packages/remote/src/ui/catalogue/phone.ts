import type { PhoneArgs, PhoneGrants, PhoneOp, PhoneValue } from '#cluster-mesh/trunk';
import { messages, type MessageKey } from '../i18n/messages.ts';
import { setLabel, setText, type Values } from '../i18n/text.ts';
import { createPhoneKey, phoneChallenge, phoneOrigin, usePhoneKey } from '../phone-key.ts';
import { action } from '../session-controls/view.ts';

/** A state of the panel: its words, and the ones of its only main button. */
type Screen = { [K in MessageKey]: K extends `${infer S}.action` ? Extract<MessageKey, S> : never }[MessageKey];
/** `keep`: what the person does there goes on through a cut of the network. */
interface More { values?: Values; main?: MessageKey; before?: HTMLElement[]; after?: HTMLElement[]; others?: [MessageKey, () => void][]; keep?: boolean }
interface Target { readonly connection?: string; readonly node: string }

const command = 'h2a remote autostart --confirm autostart';
const alias: Readonly<Record<string, string>> = { origin: 'blocked', login: 'signed-out', proof: 'cancelled', 'no-key': 'noKey' };
/** The screen of a refusal. An error of the browser has none. */
const screenOf = (code: string, screen = 'phone.' + (alias[code] ?? code)) => Object.hasOwn(messages, screen + '.action') ? screen as Screen : undefined;

/** Authorizes this phone, shares sessions and withdraws them. The workstation decides: this panel only asks. */
export function phonePanel(doc: Document, send: typeof fetch, changed: () => void) {
  const win = doc.defaultView!;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '') => Object.assign(doc.createElement(tag), { className });
  const says = (key: MessageKey, values?: Values, node: HTMLElement = make('p')) => { setText(node, key, values); return node; };
  const snippet = (shown: string) => Object.assign(make('pre', 'st-codeSnippet'), { textContent: shown });
  const panel = make('section', 'remote-phone'), said = Object.assign(make('p'), { tabIndex: -1, ariaLive: 'polite' });
  let life = new AbortController();
  let target: Target | undefined, view: Screen | undefined, checked: string | undefined, receipt: PhoneGrants | undefined;
  // The code stays in memory only, until the authorization ends.
  let typed = '', allowed = false, empty = false, held = false, keeps = false, working = false;
  const at = () => target && target.connection + ' ' + target.node;

  async function call<O extends PhoneOp>(op: O, args: PhoneArgs<O>): Promise<PhoneValue<O>> {
    const { signal } = life, to = target, key = at(), write = op === 'allow' || op === 'share' || op === 'undo';
    if (!to?.connection) throw Error(to ? 'update-site' : 'away');
    // The site relays nothing else before the workstation has answered this on its link.
    if (op !== 'check' && checked !== key) await call('check', {});
    // The site itself waits 30 s at most.
    const answer = await send('/api/v1/phone', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(35_000), body: JSON.stringify({ op, args }),
      headers: { 'Content-Type': 'application/json', 'X-Remote-Connection': to.connection, 'X-Remote-Node': to.node },
    }).catch(() => { throw Error(write ? 'uncertain' : target ? 'unavailable' : 'away'); });
    const body: { code?: unknown; value?: unknown } | null = await answer.json().catch(() => null);
    signal.throwIfAborted();
    const code = typeof body?.code === 'string' ? body.code : undefined;
    if (answer.status === 404 || answer.status === 405 || (!code && answer.ok && answer.headers.get('Sentropic-Phone') !== '1')) throw Error('update-site');
    if (code) throw Error(screenOf(code) ? code : 'unavailable');
    if (!answer.ok || !body?.value) throw Error(write ? 'uncertain' : 'unavailable');
    if (op === 'check') [checked, allowed] = [key, (body.value as PhoneValue<'check'>).allowed];
    return body.value as PhoneValue<O>;
  }
  function freeze(on: boolean) {
    working = on;
    for (const control of panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) control.disabled = on;
  }
  /** One request at a time. A verification opens inside the tap that asks for it. */
  async function run(step: () => Promise<void>, retry: () => void = home) {
    if (working) return;
    const mine = life, from = at();
    held = panel.contains(doc.activeElement);
    freeze(true);
    try { await step(); } catch (error) {
      const code = error instanceof Error ? error.message : '';
      // A link replaced meanwhile says nothing of the sign-in: the person stays where they were.
      if (mine === life && (code !== 'signed-out' || from === at())) refuse(screenOf(code) ?? 'phone.cancelled', retry);
    }
    if (mine !== life) return;
    freeze(held = false);
    if (target && !view) home(); else changed();
  }
  function show(screen: Screen, next: () => void, { values, main = `${screen}.action` as MessageKey, before = [], after = [], others = [], keep = false }: More = {}) {
    const focused = held || panel.contains(doc.activeElement), bar = make('div', 'st-filterBar'), undoing = make('div', 'st-filterBar remote-receipt');
    [view, keeps] = [screen, keep];
    action(bar, main, next, 'primary');
    for (const [key, other] of others) action(bar, key, other);
    if (receipt && screen !== 'phone.success' && screen !== 'phone.oneShared') {
      undoing.append(says('phone.success', { n: receipt.length }));
      action(undoing, 'phone.success.action', undo);
    }
    panel.replaceChildren(says(screen, values, said), ...before, bar, ...(undoing.firstChild ? [undoing] : []), ...after);
    if (focused) said.focus();
    if (!working) changed();
  }
  function refuse(screen: Screen, retry: () => void) {
    if (screen === 'phone.noKey') return noKey();
    const browser = screen === 'phone.browser', doubt = screen.startsWith('phone.uncertain'), address = win.location.origin + '/';
    if (screen === 'phone.code' || screen === 'phone.uncertainKey') typed = '';
    if (doubt) checked = undefined;
    const next: Partial<Record<Screen, () => void>> = {
      'phone.code': ask, 'phone.cancelled': retry, 'phone.expired': retry, 'phone.changed': list, 'phone.large': list,
      'phone.uncertain': list, 'phone.uncertainKey': () => look(true),
      'phone.signed-out': () => win.location.assign('/auth/login'), 'phone.update-site': () => win.location.reload(),
      'phone.automatic': () => show('phone.automatic', home, { before: [snippet(command)], main: 'phone.away.action' }),
      // Refused, the address stays on screen to copy by hand.
      'phone.browser': () => void win.navigator.clipboard.writeText(address).catch(() => {}),
    };
    const others: More['others'] = browser ? [['phone.cancelled.action', home]] : [];
    if (screen === 'phone.cancelled') others.push(['phone.openBrowser', () => refuse('phone.browser', home)]);
    if (screen === 'phone.cancelled' && allowed) others.push(['phone.replace.action', ask]);
    show(screen, next[screen] ?? home, { before: browser ? [snippet(address)] : [], others, keep: browser || doubt });
  }

  return { panel };
}
