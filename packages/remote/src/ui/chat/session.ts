import { t } from '../i18n/text.ts';
import type { openTerminal } from '../terminal/view.ts';
import { commands } from './commands.ts';
import { controls } from './controls.ts';
import { projection } from './model.ts';
import { connectChat, type FeedState } from './reader.ts';
import { thread } from './thread.ts';

export function sessionChat(parent: HTMLElement, terminal: ReturnType<typeof openTerminal>, sid: string,
  fetcher: typeof fetch, panes: (available: boolean, count: number) => void) {
  const doc = parent.ownerDocument;
  const win = doc.defaultView!;
  const banner = Object.assign(doc.createElement('p'), { slot: 'status' });
  banner.setAttribute('role', 'status');
  parent.append(banner);
  let model = projection();
  let state: FeedState = 'connecting';
  let view: string | undefined;
  let cursor: string | undefined;
  let stop: (() => string | undefined) | undefined;
  let frame = 0;
  let expiry: ReturnType<typeof setTimeout>;
  let waiting: ReturnType<typeof setTimeout>;
  let lost = false;
  let shown = false;
  const actions = commands(sid, fetcher, () => ({
    model, controller: terminal.snapshot(), live: state === 'live',
  }), () => render(false));
  const panel = controls(parent, actions);
  const log = thread(parent, panel.permission);
  parent.append(parent.querySelector('[slot=composer]')!);

  function render(changed: boolean) {
    for (const [id, card] of model.pending) {
      if (card.expiresAt <= Date.now()) {
        card.value = 'expired';
        delete card.approvalId;
        model.pending.delete(id);
      }
    }
    const supported = model.capabilities?.structuredDeltas === 'installed-qualified';
    const status = state === 'live' && !supported ? 'unavailable' : state;
    banner.textContent = [
      lost || model.gap ? t(doc, 'chat.feed.gap') : '',
      status === 'gap' || (status === 'live' && model.messages.size) ? '' : t(doc, `chat.feed.${status}`),
    ].filter(Boolean).join(' ');
    panel.render(state === 'revoked');
    log.render(model, changed);
    // A cut does not take the conversation off the screen; only an answer does.
    if (supported || (state !== 'offline' && state !== 'connecting')) {
      shown = supported && state !== 'unavailable' && state !== 'revoked';
    }
    panes(shown, model.pending.size);
    clearTimeout(expiry);
    const next = Math.min(...[...model.pending.values()].map(p => p.expiresAt).filter(at => at > Date.now()));
    if (Number.isFinite(next)) expiry = setTimeout(() => render(false), Math.min(next - Date.now() + 1, 2147483647));
  }
  function reset() {
    model = projection();
    log.clear();
  }
  const unsubscribe = terminal.subscribe(snapshot => {
    if (!snapshot.writable) { model.invalidate(); actions.freeze(); }
    if (snapshot.view !== view || snapshot.ended) {
      cursor = stop?.() ?? cursor;
      stop = undefined;
      clearTimeout(waiting);
      model.invalidate();
      model.capabilities = undefined;
      view = snapshot.view;
      if (view) {
        waiting = setTimeout(() => {
          if (state === 'connecting') { state = 'unavailable'; render(false); }
        }, 5000);
        stop = connectChat(fetcher, sid, view, {
          reset(continued) { if (!continued) reset(); },
          state(value) {
            if (value === 'gap') lost = true;
            if (value !== 'live') { actions.freeze(); model.invalidate(); }
            if (value === 'revoked') { reset(); actions.dispose(); }
            state = value;
            render(false);
          },
          receipt: actions.reconcile,
          apply(event) {
            const previous = model.capabilities?.revision;
            if (!model.apply(event)) return;
            if (previous !== undefined && model.capabilities?.revision !== previous) actions.fenceRevision();
            if (!terminal.snapshot().writable) model.invalidate();
            if (event.type === 'status') actions.reconcile(event.data);
            if (!frame) frame = win.requestAnimationFrame(() => { frame = 0; render(true); });
          },
        }, cursor);
      } else state = 'offline';
    }
    if (snapshot.ended) {
      cursor = undefined;
      reset();
      actions.dispose();
      state = 'revoked';
    }
    else if (snapshot.mapped && !view) state = 'unavailable';
    render(false);
  });
  return {
    focus: panel.focus,
    dispose() {
      unsubscribe();
      stop?.();
      win.cancelAnimationFrame(frame);
      clearTimeout(waiting);
      clearTimeout(expiry);
      actions.dispose();
      reset();
      parent.replaceChildren();
    },
  };
}
