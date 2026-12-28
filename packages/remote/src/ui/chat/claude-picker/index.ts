import type { ClaudeFeed, Model, Ready, Refusal } from './contract.ts';
import { order, permits, type Outcome, type Target } from './order.ts';
import { readings } from './reading.ts';

type Warning = { target: Model; revision: string; decide(allowReread?: boolean): void };
export interface Screen {
  status: 'loading' | 'pending' | 'ready' | 'busy' | 'inspect' | 'unavailable' | Outcome['status'];
  reason?: Refusal;
  selection?: Ready;
  retained?: Ready['current'];
  warning?: Warning;
  locked: boolean;
  inspect: boolean;
  recover: boolean;
  choose(target: Target): void;
}

interface Options {
  sid: string; fetcher: typeof fetch; source: ClaudeFeed;
  terminal: {
    snapshot(): { view?: string; epoch?: number; writable: boolean; inputBusy?: boolean; unsure: boolean; catchingUp: boolean };
    withControl(run: () => void, dropped: () => void): void;
    setChanging(value: boolean): void;
  };
  context(): { blocked: boolean; capRevision: unknown };
  render(screen?: Screen): void;
}

export function claudePicker({ sid, fetcher, source, terminal, context, render }: Options) {
  let warning: Warning | undefined;
  let acquiring: object | undefined;
  let pending: ReturnType<typeof order> | undefined;
  let outcome: Outcome | undefined;
  let outcomeRevision: string | null | undefined;
  let recover = false;
  let lastView: string | undefined;
  const feed = readings(source, () => {
    // A previous result must not describe a different list or hide a new block.
    const state = feed.state;
    if (outcome && (state?.availability !== 'ready' || state.revision !== outcomeRevision ||
        state.expiresAtMs <= Date.now() || (state.change.reason && state.change.reason !== 'not-controller'))) {
      outcome = recover ? { status: 'uncertain' } : undefined;
    }
    pending?.observe(feed.selection);
    paint();
  }, result => pending?.settle(result));

  function allowed() {
    const { view, inputBusy, unsure, catchingUp } = terminal.snapshot();
    const { blocked, capRevision } = context();
    const state = feed.state;
    return view && view === feed.view && !inputBusy && !unsure && !catchingUp &&
      !blocked && Number.isSafeInteger(capRevision) && state &&
      (state.availability === 'ready' || state.availability === 'inspect') &&
      (state.change.ready || state.change.reason === 'not-controller');
  }

  function paint() {
    if (!feed.present && !recover) return render(undefined);
    const state = feed.state;
    const locked = !!(pending || acquiring || !allowed());
    const selection = recover ? undefined : pending ? pending.before : feed.selection;
    const retained = !recover && !selection && outcome?.status === 'refused' &&
      state?.availability === 'ready' && state.expiresAtMs > Date.now() ? state.current : undefined;
    if (locked || !selection || warning && (warning.revision !== selection.revision ||
        !selection.choices.some(row => row.id === warning?.target.id && row.name === warning.target.name))) warning = undefined;
    const inspect = state?.availability === 'inspect' || state?.availability === 'ready' && (!selection ||
      !selection.current.level && !!selection.choices.find(row => row.id === selection.current.model.id)?.levels.length);
    const reason = state?.reason ?? (state?.change.reason === 'not-controller' ? null : state?.change.reason);
    const unavailable = state?.availability === 'unavailable';
    const status = pending || acquiring ? 'pending' : unavailable ? 'unavailable' : outcome?.status ??
      (feed.loading ? 'loading' : reason ? 'busy' : selection ? 'ready' : inspect ? 'inspect' : 'unavailable');
    const revision = selection?.revision;
    const view = feed.view;
    render({ selection, retained, locked, inspect, recover, warning, status,
      reason: !unavailable && outcome?.status === 'refused' ? outcome.reason : reason ?? undefined,
      choose: target => { if (feed.view === view) choose(target, revision); },
    });
  }

  function finish(value: Outcome) {
    const revision = pending?.before?.revision;
    pending?.cancel();
    pending = acquiring = undefined;
    terminal.setChanging(false);
    if (value.status === 'uncertain') recover = true;
    if (value.status === 'inspected') recover = false;
    if (value.status === 'uncertain' || value.status === 'refused' && value.reason === 'stale' &&
        revision === feed.selection?.revision) feed.discard();
    outcome = value;
    outcomeRevision = feed.state?.revision;
    paint();
  }

  function choose(target: Target, revision?: string) {
    const before = feed.selection;
    if (!allowed() || acquiring || pending || warning || !permits(before, target)) return;
    if (!('inspect' in target) && (recover || !revision || revision !== before?.revision)) return;
    const { capRevision } = context();
    const view = feed.view!;
    const request = (allowReread?: boolean) => {
      const attempt = acquiring = {};
      outcome = undefined;
      paint();
      terminal.withControl(() => {
        if (acquiring !== attempt) return;
        const { writable, epoch } = terminal.snapshot();
        if (!writable || !epoch || !allowed() || feed.view !== view || context().capRevision !== capRevision ||
            feed.selection?.revision !== before?.revision || !permits(feed.selection, target)) {
          return finish({ status: 'refused', reason: 'stale' });
        }
        acquiring = undefined;
        pending = order({ sid, fetcher, view, epoch, capRevision: Number(capRevision), before, finish,
          action: 'inspect' in target ? { inspect: true } : 'model' in target ?
            { revision: before!.revision, model: target.model, allowReread } : { revision: before!.revision, level: target.level },
        });
        terminal.setChanging(true);
        paint();
        void pending.submitChange();
      }, () => { if (acquiring === attempt) finish({ status: 'refused', reason: 'not-controller' }); });
    };
    if (!('model' in target)) return request();
    const confirmation: Warning = { target: before!.choices.find(row => row.id === target.model)!, revision: before!.revision, decide(allow) {
      if (warning !== confirmation) return;
      warning = undefined;
      if (allow === undefined || !allowed() || capRevision !== context().capRevision || before?.revision !== feed.selection?.revision) return paint();
      request(allow);
    } };
    warning = confirmation;
    paint();
  }

  function refresh() {
    const { view, epoch, writable } = terminal.snapshot();
    if (pending && (!writable || pending.epoch !== epoch || view !== feed.view)) finish({ status: 'uncertain' });
    if (view !== feed.view) {
      warning = acquiring = undefined;
      // Keep the safety warning through a cut. A different authorized view starts from scratch.
      if (view && view !== lastView) recover = false;
      if (view) lastView = view;
      outcome = recover ? { status: 'uncertain' } : undefined;
      feed.bind(view);
    }
    paint();
  }

  return { refresh, dispose() {
    feed.bind();
    acquiring = warning = undefined;
    pending?.cancel();
    if (pending) terminal.setChanging(false);
    pending = undefined;
  } };
}
