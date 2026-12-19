import type { TerminalState } from '../terminal/view.ts';
import type { Permission, Projection } from './model.ts';
import { sessionPath, type Fields } from './reader.ts';

const qualified = 'installed-qualified';
interface Context { model: Projection; controller: TerminalState; live: boolean }

export function commands(sid: string, fetcher: typeof fetch, context: () => Context, changed: () => void) {
  let request: AbortController | undefined;
  let deadline: ReturnType<typeof setTimeout>;
  let current: { key: string; content: string } | undefined;
  let fencedEpoch: number | undefined;
  let outcome = '';
  let draft = '';
  function blocked(card?: Permission): string {
    // The source carries no ordered choices from the running CLI. A fixed phone menu cannot match
    // every upstream request, so each permission stays on the workstation and the card is read-only.
    if (card) return card.expiresAt <= Date.now() || !Number.isSafeInteger(card.expiresAt) ? 'expired' : 'native';
    const { controller, model, live } = context();
    const caps = model.capabilities;
    if (!live || !controller.view || caps?.structuredDeltas !== qualified) return 'unavailable';
    if (current) return outcome;
    if (caps.literalInput !== qualified) return 'literal';
    if (!controller.writable || !controller.epoch || !Number.isSafeInteger(caps.revision)) return 'observe';
    if (controller.epoch === fencedEpoch) return 'reacquire';
    if (model.pending.size) return 'approval';
    if (caps.readyForInput !== true) return 'busy';
    return '';
  }

  function finish(value: string) {
    if (!current) return;
    clearTimeout(deadline);
    request?.abort();
    request = undefined;
    outcome = value;
    if (value === 'applied' && current.content === draft) draft = '';
    if (value !== 'uncertain') current = undefined;
    changed();
  }

  async function dispatch(path: string, body: Fields) {
    const { controller, model } = context();
    const key = controller.epoch + ':' + crypto.randomUUID();
    current = { key, content: draft };
    outcome = 'pending';
    const operation = request = new AbortController();
    deadline = setTimeout(() => finish('uncertain'), 30000);
    changed();
    try {
      const response = await fetcher(path, {
        method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
        cache: 'no-store', signal: operation.signal, body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key,
          'X-Remote-View': controller.view!, 'X-Remote-Epoch': String(controller.epoch),
          'X-Remote-Revision': String(model.capabilities!.revision) },
      });
      if (request !== operation) return;
      if (response.status === 413) return finish('oversize');
      if ([400, 401, 403, 409, 503].includes(response.status)) return finish('refused');
      if (!response.ok) return finish('uncertain');
      const receipt = await response.json();
      if (request === operation) reconcile(receipt);
    } catch { if (request === operation) finish('uncertain'); }
  }
  function reconcile(data: Fields) {
    // Only a receipt correlated with this write's own key proves delivery.
    if (!current || data.inputId !== current.key) return;
    if (data.state === 'user_message') finish('applied');
    else if (['applied', 'refused', 'uncertain'].includes(String(data.disposition))) finish(String(data.disposition));
  }
  return {
    blocked, reconcile,
    fenceRevision() {
      fencedEpoch = context().controller.epoch;
      if (current) finish('uncertain');
    },
    get outcome() { return outcome; },
    get draft() { return draft; },
    edit(value: string) { if (!current) { draft = value; outcome = ''; } },
    send(message: string) {
      if (blocked() || message !== draft || !message.trim()) return;
      if (new TextEncoder().encode(message).length > 8192 || /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(message)) {
        outcome = 'invalid';
        changed();
        return;
      }
      void dispatch(sessionPath(sid) + '/messages', { content: message, clientCapabilities: { serverToolApproval: true } });
    },
    freeze() { if (current && outcome === 'pending') finish('uncertain'); },
    dispose() { clearTimeout(deadline); request?.abort(); request = current = undefined; draft = outcome = ''; },
  };
}
export type Commands = ReturnType<typeof commands>;
