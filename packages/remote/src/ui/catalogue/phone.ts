import type { PhoneArgs, PhoneGrants, PhoneOp, PhoneValue } from '#cluster-mesh/trunk';
import { messages, type MessageKey } from '../i18n/messages.ts';
import { setActionText, setLabel, setText, type Values } from '../i18n/text.ts';
import { createPhoneKey, phoneChallenge, phoneOrigin, usePhoneKey } from '../phone-key.ts';
import { action } from '../session-controls/view.ts';

/** A state of the panel: its words, and the ones of its only main button. */
type Screen = { [K in MessageKey]: K extends `${infer S}.action` ? Extract<MessageKey, S> : never }[MessageKey];
/** `keep`: what the person does there goes on through a cut of the network. */
interface More { values?: Values; main?: MessageKey; before?: HTMLElement[]; after?: HTMLElement[]; others?: [MessageKey, () => void][]; keep?: boolean }
interface Target { readonly connection?: string; readonly node: string; readonly station?: string }

const command = 'h2a remote autostart --confirm autostart';
const text = (value: unknown) => typeof value === 'string' && value.length > 0;
const encoded = (value: unknown) => typeof value === 'string' && value.length > 0 &&
  /^(?:[\w-]{4})*(?:[\w-][AQgw]|[\w-]{2}[AEIMQUYcgkosw048])?$/.test(value);
const count = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 65535;
function validValue(op: PhoneOp, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const fingerprint = () => typeof v.fingerprint === 'string' && /^[0-9a-f]{16}$/.test(v.fingerprint);
  switch (op) {
    case 'check': return v.allowed === false || (v.allowed === true && fingerprint());
    case 'begin': return [v.nonce, v.user].every(encoded);
    case 'allow': return fingerprint();
    case 'list': return [v.scope, v.stamp].every(text) && [v.nonce, v.id].every(encoded) && [v.kept, v.excluded, v.other].every(count) &&
      Array.isArray(v.rows) && v.rows.length <= 64 && v.rows.every(row => Array.isArray(row) && row.length === 7 &&
        row.slice(0, 3).every(text) && (row[3] === null || text(row[3])) &&
        (row[4] === 'conversation' || row[4] === 'terminal') && typeof row[5] === 'boolean' && text(row[6]));
    case 'share': return Array.isArray(v.grants) && v.grants.length > 0 && v.grants.length <= 64 &&
      v.grants.every(pair => Array.isArray(pair) && pair.length === 2 && text(pair[0]) && encoded(pair[1]));
    case 'undo': return count(v.removed);
  }
}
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
  const station = Object.assign(make('p', 'remote-phone-station'), { dir: 'auto', hidden: true });
  panel.append(said, station);
  let life = new AbortController();
  let target: Target | undefined, view: Screen | undefined, checked: string | undefined, receipt: PhoneGrants | undefined;
  let lastTarget: Target | undefined, targetRevision = 0, runningRevision = 0;
  // The code stays in memory only, until the authorization ends.
  let typed = '', allowed = false, empty = false, held = false, keeps = false, working = false;
  const at = () => target && target.connection + ' ' + target.node;

  async function call<O extends PhoneOp>(op: O, args: PhoneArgs<O>): Promise<PhoneValue<O>> {
    const { signal } = life, to = target, key = at(), write = op === 'allow' || op === 'share' || op === 'undo';
    if (runningRevision !== targetRevision) throw Error('away');
    if (!to?.connection) throw Error(to ? 'update-site' : 'away');
    // The site relays nothing else before the workstation has answered this on its link.
    if (op !== 'check' && checked !== key) {
      await call('check', {});
      return call(op, args);
    }
    // The site itself waits 30 s at most.
    const answer = await send('/api/v1/phone', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(35_000), body: JSON.stringify({ op, args }),
      headers: { 'Content-Type': 'application/json', 'X-Remote-Connection': to.connection, 'X-Remote-Node': to.node },
    }).catch(() => { throw Error(write ? 'uncertain' : target ? 'unavailable' : 'away'); });
    const body: { code?: unknown; value?: unknown } | null = await answer.json().catch(() => null);
    signal.throwIfAborted();
    const code = typeof body?.code === 'string' ? body.code : undefined;
    const unreadable = write ? 'uncertain' : 'unavailable';
    if (answer.status === 404 || answer.status === 405) throw Error('update-site');
    if (answer.ok && answer.headers.get('Sentropic-Phone') !== '1') throw Error(write ? unreadable : 'update-site');
    if (!answer.ok && code) throw Error(code === 'changed' && op !== 'share' ? 'notApplied' : screenOf(code) ? code : 'unavailable');
    if (!answer.ok || !body || Object.keys(body).length !== 1 || !validValue(op, body.value)) throw Error(unreadable);
    if (op === 'undo' && (body.value as PhoneValue<'undo'>).removed > (args as PhoneArgs<'undo'>).grants.length) throw Error(unreadable);
    if (runningRevision !== targetRevision) throw Error('away');
    if (op === 'check') {
      if (key !== at() && target) return call(op, args);
      if (key === at()) [checked, allowed] = [key, (body.value as PhoneValue<'check'>).allowed];
    }
    return body.value as PhoneValue<O>;
  }
  function freeze(on: boolean) {
    working = on;
    for (const control of panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) control.disabled = on;
  }
  /** One request at a time. A verification opens inside the tap that asks for it. */
  async function run(step: () => Promise<void>, retry: () => void = home, focus = true) {
    if (working) return false;
    const mine = life, startedAt = at(), from = runningRevision = targetRevision;
    held = focus || panel.contains(doc.activeElement);
    freeze(true);
    changed();
    try { await step(); } catch (error) {
      const code = error instanceof Error ? error.message : '';
      // A link replaced meanwhile says nothing of the sign-in: the person stays where they were.
      if (mine === life && from === targetRevision && (code !== 'signed-out' || startedAt === at())) refuse(screenOf(code) ?? 'phone.unavailable', retry);
    }
    if (mine !== life) return false;
    if (from !== targetRevision) view = undefined;
    freeze(held = false);
    if (target && !view) home(); else changed();
    return from === targetRevision;
  }
  function show(screen: Screen, next: () => void, { values, main = `${screen}.action` as MessageKey, before = [], after = [], others = [], keep = false }: More = {}) {
    if (working && runningRevision !== targetRevision) return;
    const focused = held || panel.contains(doc.activeElement), bar = make('div', 'st-filterBar'), undoing = make('div', 'st-filterBar remote-receipt');
    const done = screen === 'phone.success' || screen === 'phone.oneShared';
    [view, keeps] = [screen, keep];
    const tap = (next: () => void) => () => {
      if (working) return;
      said.focus({ preventScroll: true });
      next();
    };
    // After a share the way back is a plain button: nothing invites to it.
    setActionText(action(bar, null, tap(next), done ? 'secondary' : 'primary'), main);
    for (const [key, other] of others) action(bar, key, tap(other));
    if (receipt && !done) {
      undoing.append(says(receipt.length === 1 ? 'phone.oneShared' : 'phone.success', { n: receipt.length }));
      action(undoing, 'phone.success.action', tap(undo));
    }
    says(screen, values, said);
    if (!said.parentNode) panel.append(said, station);
    while (station.nextSibling) station.nextSibling.remove();
    panel.append(...before, bar, ...(undoing.firstChild ? [undoing] : []), ...after);
    if (focused) said.focus();
    if (!working) changed();
  }
  function refuse(screen: Screen, retry: () => void) {
    if (screen === 'phone.noKey') return noKey();
    const browser = screen === 'phone.browser', doubt = screen.startsWith('phone.uncertain'), address = win.location.origin + '/';
    const feedback = Object.assign(make('p', 'remote-phone-copy'), { ariaLive: 'polite' });
    if (screen === 'phone.code' || screen === 'phone.uncertainKey') typed = '';
    if (doubt) checked = undefined;
    const next: Partial<Record<Screen, () => void>> = {
      'phone.code': ask, 'phone.cancelled': retry, 'phone.expired': retry, 'phone.changed': list, 'phone.large': list,
      'phone.uncertain': list, 'phone.uncertainKey': () => look(true),
      'phone.signed-out': () => win.location.assign('/auth/login'), 'phone.update-site': () => win.location.reload(),
      'phone.automatic': () => show('phone.automatic', home, { before: [snippet(command)], main: 'phone.away.action' }),
      'phone.browser': () => run(async () => {
        try { await win.navigator.clipboard.writeText(address); setText(feedback, 'phone.copied'); }
        catch { setText(feedback, 'phone.copyFailed'); }
      }),
    };
    const others: More['others'] = browser ? [['phone.cancelled.action', home]] : [];
    if (screen === 'phone.cancelled') others.push(['phone.openBrowser', () => refuse('phone.browser', home)]);
    if (screen === 'phone.cancelled' && allowed) others.push(['phone.replace.action', ask]);
    show(screen, next[screen] ?? home, { before: browser ? [snippet(address), feedback] : [], others, keep: browser || doubt });
  }

  /** `doubt`: the answer to an authorization was lost, and this key can also be the one from before it. */
  const look = (doubt: boolean): void => void run(async () => {
    const state = await call('check', {});
    if (!state.allowed) noKey();
    else if (doubt) show('phone.registered', home, compared(state.fingerprint));
    else show('phone.returning', list, { others: [['phone.replace.action', ask]] });
  }, home, doubt);
  const compared = (f: string): More => ({ values: { f }, before: [says('phone.compare'), snippet('h2a remote status')], keep: true });
  function home() { look(false); }
  function noKey() { allowed = false; show(empty ? 'phone.noKeyEmpty' : 'phone.noKey', ask); }
  const back: [MessageKey, () => void][] = [['phone.back', () => { typed = ''; home(); }]];
  function ask() {
    if (!phoneOrigin(win)) return refuse('phone.browser', home);
    const form = make('form', 'st-field');
    const code = Object.assign(make('input', 'st-control st-control--md'), { id: 'phone-code', value: typed, autocomplete: 'off', autocapitalize: 'characters', spellcheck: false });
    const error = Object.assign(make('p'), { id: 'phone-code-format', ariaLive: 'polite' });
    code.setAttribute('aria-describedby', error.id);
    form.append(says('enrol.code', undefined, Object.assign(make('label', 'st-field__label'), { htmlFor: code.id })), code, error);
    const next = () => {
      if (working) return;
      typed = code.value.toUpperCase().replace(/[\s-]/g, '');
      if (/^[A-HJ-NP-Z2-9]{10}$/.test(typed)) begin();
      else { setText(error, 'phone.codeFormat'); code.setAttribute('aria-invalid', 'true'); code.focus(); }
    };
    form.onsubmit = event => { event.preventDefault(); next(); };
    show('phone.codeForm', next, { before: [snippet(command), form], others: back, keep: true });
  }
  const begin = (): void => void run(async () => {
    const { signal } = life, number = await call('begin', { code: typed });
    show(allowed ? 'phone.replace' : 'phone.create', () => run(async () => {
      const made = await createPhoneKey(win, win.location.hostname, number, signal).catch(keyCancelled);
      signal.throwIfAborted();
      const { fingerprint } = await call('allow', made).catch((error: Error) => { throw error.message === 'uncertain' ? Error('uncertainKey') : error; });
      [typed, allowed] = ['', true];
      show('phone.allowed', list, compared(fingerprint));
    }, begin), { others: back, keep: true });
  }, ask);
  function keyCancelled(): never { throw Error('cancelled'); }
  const list = (): void => void run(async () => {
    const origin = phoneOrigin(win), { signal } = life;
    if (!origin) throw Error('browser');
    const { kept: k, excluded: e, other: o, ...order } = await call('list', {}), { rows } = order;
    // What a tap signs is ready before its button is: nothing comes between the tap and the verification.
    const orders = new Map(await Promise.all(['all', ...rows.map(row => row[0])].map(async pick => [pick, await phoneChallenge(origin, order, pick)] as const)));
    signal.throwIfAborted();
    const share = (pick: string) => run(async () => {
      const signed = await usePhoneKey(win, win.location.hostname, order.nonce, pick, order.id, orders.get(pick)!, signal).catch(keyCancelled);
      signal.throwIfAborted();
      receipt = (await call('share', signed)).grants;
      show(receipt.length === 1 ? 'phone.oneShared' : 'phone.success', undo, { values: { n: receipt.length }, others: [['phone.changed.action', list]] });
    }, list);
    const lines = rows.map(([sid, , , tool, kind, bulk, name]) => {
      const line = make('div', 'st-filterBar remote-phone-row'), about = make('div');
      about.append(says(kind === 'conversation' ? 'phone.conversation' : 'phone.terminal', { name, tool: tool ? ' · ' + tool : '' }));
      if (!bulk) about.append(says('phone.separate'));
      line.append(about);
      setLabel(action(line, 'phone.share', () => share(sid)), 'phone.shareName', 'aria-label', { name });
      return line;
    });
    const n = rows.length, m = rows.filter(row => row[5]).length;
    const more = { values: { n, m }, before: n ? [says('phone.disclosure')] : [], after: [...lines, says('phone.counts', { k, e, o })], keep: true };
    if (m) show('phone.list', () => share('all'), more);
    else show(n ? 'phone.individual' : 'phone.empty', list, more);
  });
  /** These exact shares and no other, without a key nor a new verification. */
  const withdraw = (grants: PhoneGrants) => run(async () => {
    const { removed: n } = await call('undo', { grants });
    receipt = undefined;
    const total = grants.length;
    show(n === 0 ? 'phone.withdrawnZero' : n < total ? 'phone.withdrawnPartial' : 'phone.withdrawn', home, { values: { n, total } });
  });
  function undo() { if (receipt) void withdraw(receipt); }

  return {
    panel, withdraw, focus: () => said.focus(),
    get visible() { return target !== undefined && view !== undefined; },
    get showsAutomaticStart() { return view === 'phone.automatic'; },
    /** The workstation has answered on this link. */
    get ready() { return checked !== undefined && checked === at() && !working; },
    /** The person is in the middle of something here: no session opens by itself over it. */
    get engaged() { return working || keeps || receipt !== undefined; },
    /** The workstation whose list is on screen, and whether that list is empty. */
    see(next: Target | undefined, none: boolean) {
      const before = at(), was = empty;
      [target, empty] = [next, none];
      if (next && lastTarget && next.node !== lastTarget.node) { typed = ''; keeps = false; }
      if (next && next.node !== lastTarget?.node) targetRevision++;
      if (next) lastTarget = next;
      station.textContent = next?.station ?? '';
      station.hidden = !station.textContent;
      if (at() !== before) {
        checked = receipt = undefined;
        panel.querySelector('.remote-receipt')?.remove();
        if (working ? runningRevision !== targetRevision : !keeps) view = undefined;
      }
      if (!target || working) return;
      if (!view) home(); else if (was !== none && view.startsWith('phone.noKey')) noKey();
    },
    /** The sign-in ends, or everything is stopped: nothing stays, and a late answer shows nothing. */
    clear() {
      life.abort();
      life = new AbortController();
      target = lastTarget = view = checked = receipt = undefined;
      [typed, allowed, keeps, working, held] = ['', false, false, false, false];
      while (station.nextSibling) station.nextSibling.remove();
      said.textContent = station.textContent = '';
      panel.replaceChildren();
    },
  };
}
