import type { ClaudeFeed, Model, Reading, Ready, Refusal } from './contract.ts';
import { order, permits, type Outcome, type Target } from './order.ts';
import { readings } from './reading.ts';

type Warning = { target: Model; revision: string; decide(allowReread?: boolean): void };
type Subject = 'model' | 'effort' | 'inspect';
export interface Screen {
  status: 'stale' | 'pending' | 'ready' | 'busy' | 'inspect' | 'unavailable' | Outcome['status'];
  reason?: Refusal;
  selection?: Ready;
  retained?: Ready;
  warning?: Warning;
  locked: boolean;
  inspect: boolean;
  recover: boolean;
  subject?: Subject;
  recoverySubject?: Subject;
  choose(target: Target): void;
}

const block = (state: Reading['data'] | undefined) =>
  state?.change.reason === 'not-controller' ? null : state?.change.reason;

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
  let acquiring: { subject: Subject } | undefined;
  let pending: ReturnType<typeof order> & { subject: Subject } | undefined;
  let outcome: Outcome & { subject: Subject } | undefined;
  let outcomeReading: Reading['data'] | undefined;
  let recoverySubject: Subject | undefined;
  const feed = readings(source, () => {
    const state = feed.state;
    // An unchanged poll can repeat the very block that was present when the order was refused.
    if (outcome && (state?.revision !== outcomeReading?.revision ||
        (state?.availability === 'ready' && state.expiresAtMs <= Date.now()) ||
        (outcome.status === 'refused'
          ? state?.availability !== outcomeReading?.availability || state?.reason !== outcomeReading?.reason ||
            block(state) !== block(outcomeReading)
          : state?.availability !== 'ready' || block(state)))) {
      outcome = recoverySubject ? { status: 'uncertain', subject: recoverySubject } : undefined;
    }
    pending?.observe(feed.selection);
    paint();
  }, result => pending?.settle(result));

  function allowed() {
    const { view, inputBusy, unsure, catchingUp } = terminal.snapshot();
    const { blocked, capRevision } = context();
    const state = feed.state;
    return view && view === feed.view && !feed.stale && !inputBusy && !unsure && !catchingUp &&
      !blocked && Number.isSafeInteger(capRevision) && state &&
      (state.availability === 'ready' || state.availability === 'inspect') &&
      (state.change.ready || state.change.reason === 'not-controller');
  }

  function paint() {
    const recover = recoverySubject !== undefined;
    if (!feed.present && !pending && !acquiring && !recover) return render(undefined);
    const state = feed.state;
    const stale = feed.stale;
    const locked = !!(pending || acquiring || !allowed());
    const before = pending?.before;
    const selection = recover || stale ? undefined : pending
      ? before && before.expiresAtMs > Date.now() ? before : undefined
      : feed.selection;
    const last = stale ? feed.last : state;
    const retained = !selection && last?.availability === 'ready' ? last : undefined;
    if (locked || !selection || warning && (warning.revision !== selection.revision ||
        !selection.choices.some(row => row.id === warning?.target.id && row.name === warning.target.name))) warning = undefined;
    const inspect = !stale && (state?.availability === 'inspect' || state?.availability === 'ready' && (!selection ||
      !selection.current.level && !!selection.choices.find(row => row.id === selection.current.model.id)?.levels.length));
    const reason = last?.reason ?? (!stale && state?.change.reason !== 'not-controller' ? state?.change.reason : null);
    const unavailable = state?.availability === 'unavailable';
    const status = pending || acquiring ? 'pending' : stale ? (recover ? 'uncertain' : 'stale') :
      unavailable ? 'unavailable' : outcome?.status ??
      (reason ? 'busy' : selection ? 'ready' : 'inspect');
    const revision = selection?.revision;
    const view = feed.view;
    render({ selection, retained, locked, inspect, recover, recoverySubject, warning, status,
      subject: pending?.subject ?? acquiring?.subject ?? outcome?.subject,
      reason: !stale && !unavailable && outcome?.status === 'refused' ? outcome.reason : reason ?? undefined,
      choose: target => { if (feed.view === view) choose(target, revision); },
    });
  }

  function finish(value: Outcome, subject: Subject) {
    const revision = pending?.before?.revision;
    pending?.cancel();
    pending = acquiring = undefined;
    terminal.setChanging(false);
    if (value.status === 'uncertain') recoverySubject = subject;
    if (value.status === 'inspected') recoverySubject = undefined;
    if (value.status === 'uncertain' || value.status === 'refused' && value.reason === 'stale' &&
        revision === feed.selection?.revision) feed.discard();
    outcome = { ...value, subject };
    outcomeReading = feed.state;
    paint();
  }

  function choose(target: Target, revision?: string) {
    const before = feed.selection;
    if (!allowed() || acquiring || pending || warning || !permits(before, target)) return;
    if (!('inspect' in target) && (recoverySubject || !revision || revision !== before?.revision)) return;
    const { capRevision } = context();
    const view = feed.view!;
    const subject = 'inspect' in target ? 'inspect' : 'model' in target ? 'model' : 'effort';
    const request = (allowReread?: boolean) => {
      const attempt = acquiring = { subject };
      outcome = undefined;
      paint();
      terminal.withControl(() => {
        if (acquiring !== attempt) return;
        const { writable, epoch } = terminal.snapshot();
        if (!writable || !epoch || !allowed() || feed.view !== view || context().capRevision !== capRevision ||
            feed.selection?.revision !== before?.revision || !permits(feed.selection, target)) {
          return finish({ status: 'refused', reason: 'stale' }, subject);
        }
        acquiring = undefined;
        pending = { subject, ...order({ sid, fetcher, view, epoch, capRevision: Number(capRevision), before,
          finish: value => finish(value, subject),
          action: 'inspect' in target ? { inspect: true } : 'model' in target ?
            { revision: before!.revision, model: target.model, allowReread } : { revision: before!.revision, level: target.level },
        }) };
        terminal.setChanging(true);
        paint();
        void pending.submitChange();
      }, () => { if (acquiring === attempt) finish({ status: 'refused', reason: 'not-controller' }, subject); });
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
    if (pending && (!writable || pending.epoch !== epoch || view !== feed.view)) {
      finish({ status: 'uncertain' }, pending.subject);
    }
    if (view !== feed.view) {
      warning = acquiring = undefined;
      // A new transport reference can belong to the same open conversation.
      outcome = recoverySubject ? { status: 'uncertain', subject: recoverySubject } : undefined;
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
