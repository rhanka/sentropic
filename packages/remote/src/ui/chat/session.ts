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
  const actions = commands(sid, fetcher, () => ({
    model, controller: terminal.snapshot(), live: state === 'live',
  }), () => render(false));
  const panel = controls(parent, actions);
  const log = thread(parent, panel.permission);
  parent.append(parent.querySelector('[slot=composer]')!);

  function render(changed: boolean) {
    const fr = doc.documentElement.lang === 'fr';
    for (const [id, card] of model.pending) {
      if (card.expiresAt <= Date.now()) {
        card.value = 'expired';
        delete card.approvalId;
        model.pending.delete(id);
      }
    }
    const supported = model.capabilities?.structuredDeltas === 'installed-qualified';
    const labels = {
      connecting: fr ? 'Connexion…' : 'Connecting…',
      offline: fr ? 'Reconnexion du chat…' : 'Reconnecting chat…',
      unavailable: fr ? 'Terminal uniquement. Vérifie le partage du chat sur le poste.' :
        'Terminal only. Check live chat sharing on the workstation.',
      revoked: fr ? 'Accès au chat fermé.' : 'Chat access closed.',
      gap: fr ? 'Des messages antérieurs manquent.' : 'Earlier messages are missing.',
      live: model.messages.size ? '' : fr ? 'En attente du prochain message' : 'Waiting for the next message',
    };
    const status = state === 'live' && !supported ? 'unavailable' : state;
    banner.textContent = [lost || model.gap ? labels.gap : '', labels[status]].filter(Boolean).join(' ');
    panel.render(state === 'revoked');
    log.render(model, changed);
    panes(supported && state !== 'unavailable' && state !== 'revoked', model.pending.size);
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
