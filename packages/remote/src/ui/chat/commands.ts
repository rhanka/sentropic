import { fromHttpDecision, isRemoteDecision } from '../../chat/decisions.ts';
import type { TerminalState } from '../terminal/view.ts';
import type { Permission, Projection } from './model.ts';
import { sessionPath, type Fields } from './reader.ts';

const qualified = 'installed-qualified';
interface Context { model: Projection; controller: TerminalState; live: boolean }

export function commands(sid: string, fetcher: typeof fetch, context: () => Context, changed: () => void) {
  let request: AbortController | undefined;
  let deadline: ReturnType<typeof setTimeout>;
  let current: { key: string; approval?: Permission; alias?: string; decision?: string; content?: string } | undefined;
  let fencedEpoch: number | undefined;
  let outcome = '';
  let draft = '';
  function blocked(card?: Permission): string {
    const { controller, model, live } = context();
    const caps = model.capabilities;
    if (!live || !controller.view || caps?.structuredDeltas !== qualified) return 'unavailable';
    if (current) return outcome;
    if (card && (caps.completePermissionContext !== qualified || caps.permissionResponse !== qualified)) return 'native';
    if (!card && caps.literalInput !== qualified) return 'literal';
    if (!controller.writable || !controller.epoch || !Number.isSafeInteger(caps.revision)) return 'observe';
    if (controller.epoch === fencedEpoch) return 'reacquire';
    if (card) {
      if (card.expiresAt <= Date.now() || !Number.isSafeInteger(card.expiresAt)) return 'expired';
      if (!card.approvalId || !card.target?.trim() || !card.detail?.trim() || !card.toolName || !card.scope ||
          !card.toolCallId || !/^[a-f0-9]{64}$/.test(card.argsDigest) || card.value ||
          model.pending.get(card.displayId) !== card) return 'native';
    } else {
      if (model.pending.size) return 'approval';
      if (caps.readyForInput !== true) return 'busy';
    }
    return '';
  }

  function finish(value: string) {
    if (!current) return;
    clearTimeout(deadline);
    request?.abort();
    request = undefined;
    outcome = value;
    if (value === 'applied' && current.content === draft) draft = '';
    if (current.approval && (value === 'applied' || value === 'consumed')) delete current.approval.approvalId;
    if (value !== 'uncertain') current = undefined;
    changed();
  }

  async function dispatch(path: string, body: Fields, approval?: Permission) {
    const { controller, model } = context();
    const key = controller.epoch + ':' + crypto.randomUUID();
    current = { key, approval, alias: approval?.approvalId, decision: fromHttpDecision(body.decision),
      content: approval ? undefined : draft };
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
      if (approval && [401, 403, 409].includes(response.status)) return finish('consumed');
      if ([400, 401, 403, 409, 503].includes(response.status)) return finish('refused');
      if (!response.ok) return finish('uncertain');
      const receipt = await response.json();
      if (request === operation) reconcile(receipt);
    } catch { if (request === operation) finish('uncertain'); }
  }
  function reconcile(data: Fields) {
    if (!current) return;
    if (current.approval && data.state === 'approval_resolved' && data.displayId === current.approval.displayId) {
      finish(data.outcome === current.decision ? 'applied' : 'resolved');
      return;
    }
    if (current.approval ? data.approvalId !== current.alias : data.inputId !== current.key) return;
    if (current.approval && data.disposition === 'refused') finish('consumed');
    else if (data.state === 'user_message') finish('applied');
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
    choose(card: Permission, decision: string) {
      if (blocked(card) || !isRemoteDecision(decision)) return;
      for (const [id, message] of context().model.messages) {
        if (!message.blocks.includes(card)) continue;
        const path = '/api/v1/chat/messages/' + encodeURIComponent(id.slice('assistant:'.length)) +
          '/approvals/' + encodeURIComponent(card.approvalId!);
        void dispatch(path, { decision: decision === 'allow' ? 'allow-once' : 'deny', argsDigest: card.argsDigest }, card);
        return;
      }
    },
    freeze() { if (current && outcome === 'pending') finish('uncertain'); },
    dispose() { clearTimeout(deadline); request?.abort(); request = current = undefined; draft = outcome = ''; },
  };
}
export type Commands = ReturnType<typeof commands>;
