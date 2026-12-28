import { requestOptions, sessionPath } from '../reader.ts';
import type { Action, Final, Ready, Refusal, Success } from './contract.ts';

export type Target = { inspect: true } | { model: string } | { level: string };
export type Outcome = { status: 'applied' | 'inspected' | 'uncertain' } | { status: 'refused'; reason: Refusal };

export function permits(selection: Ready | undefined, target: Target) {
  if ('inspect' in target) return true;
  if (!selection) return false;
  const { choices, current } = selection;
  if ('model' in target) return choices.some(row => row.id === target.model && row.id !== current.model.id);
  return target.level !== current.level?.token &&
    !!choices.find(row => row.id === current.model.id)?.levels.some(item => item.token === target.level);
}

const refusals: Refusal[] = [
  'tool', 'version', 'no-guard', 'route', 'layout', 'denied', 'busy', 'queued', 'card', 'draft',
  'recent-human', 'unsafe-screen', 'not-controller', 'revoked', 'deadline', 'stale', 'conflict',
  'unchanged', 'reread-required', 'timeout',
];
function refusal(reason: Refusal): Refusal {
  if (refusals.includes(reason)) return reason;
  switch (String(reason)) {
    case 'not-ready': case 'capacity': case 'in-progress': return 'busy';
    case 'reacquire-control': return 'not-controller';
    case 'view': case 'stale-view': case 'feed-unavailable': case 'unavailable': return 'stale';
    default: return 'revoked';
  }
}

function matches({ current, revision }: Success, reading: Ready) {
  const { model, level } = reading.current;
  return revision === reading.revision && current.model?.id === model.id && current.model.name === model.name &&
    current.model.provider?.key === model.provider.key && current.model.provider.name === model.provider.name &&
    (level === null ? current.level === null : current.level?.token === level.token && current.level.label === level.label);
}

interface Request {
  sid: string; fetcher: typeof fetch; view: string; capRevision: number; epoch: number;
  action: Action; before?: Ready; finish(outcome: Outcome): void;
}

/** A success and its measurement may arrive in either order. Never project a receipt as a selection. */
export function order({ sid, fetcher, view, capRevision, epoch, action, before, finish }: Request) {
  const orderId = epoch + ':' + crypto.randomUUID();
  const operation = new AbortController();
  const uncertain = () => finish({ status: 'uncertain' });
  const timer = setTimeout(uncertain, 30_000);
  let proof: Success | undefined;
  let measurement: Ready | undefined;

  function verify() {
    if (!measurement || !proof) return;
    if (!matches(proof, measurement)) return uncertain();
    finish({ status: proof.disposition });
  }

  function settle(result: Final) {
    if (operation.signal.aborted || proof || result.orderId !== orderId) return;
    if (result.disposition === 'uncertain') return uncertain();
    if (result.disposition === 'refused') return finish({ status: 'refused', reason: refusal(result.reason) });
    const { current, revision, disposition } = result;
    // The workstation issues fresh opaque IDs. Match the original target by name or token.
    if (!revision || revision === before?.revision || !current?.model ||
        disposition !== ('inspect' in action ? 'inspected' : 'applied')) return uncertain();
    if ('model' in action && (current.level !== null ||
        current.model.name !== before?.choices.find(item => item.id === action.model)?.name)) return uncertain();
    if ('level' in action && (current.model.name !== before?.current.model.name ||
        current.level?.token !== action.level)) return uncertain();
    proof = result;
    verify();
  }

  async function submitChange() {
    const options = requestOptions(view);
    try {
      const response = await fetcher(sessionPath(sid) + '/changes', {
        ...options, method: 'POST', signal: operation.signal, body: JSON.stringify(action),
        headers: { ...options.headers, 'Content-Type': 'application/json', 'Idempotency-Key': orderId,
          'X-Remote-Epoch': String(epoch), 'X-Remote-Revision': String(capRevision) },
      });
      const body = await response.json().catch(() => null);
      if (operation.signal.aborted || proof) return;
      if ([400, 401, 403, 409, 413, 503].includes(response.status)) {
        return finish({ status: 'refused', reason: refusal(body?.reason) });
      }
      if (body?.orderId !== orderId) return uncertain();
      if (response.status === 200) settle(body);
      else if (response.status !== 202 || body.disposition !== 'pending') uncertain();
    } catch {
      if (!operation.signal.aborted && !proof) uncertain();
    }
  }

  return {
    submitChange, settle, before, epoch,
    observe(selection?: Ready) {
      measurement = selection?.revision === before?.revision ? undefined : selection;
      verify();
    },
    cancel() { clearTimeout(timer); operation.abort(); },
  };
}
