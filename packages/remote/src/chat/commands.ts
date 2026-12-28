import { isClaudeAction, isClaudeFrame, type ClaudeAction } from '#cluster-mesh/trunk';
import type { ChatMutation, ChatOutcome, RemoteBroker } from '../broker/broker.ts';
import type { CommandRequest } from '../server/chat-command-routes.ts';
import type { BrokerClock } from '../broker/protocol.ts';
import { recordLength } from '../server/jcs-wire.ts';
import { trackClaude } from './delivery.ts';
import { permission, validAnswer } from './permission.ts';
import { refuse, type CommandStore, type Reply, type Reservation } from './reservations.ts';

export type Payload = Exclude<ChatMutation['payload'], { t: 'x-sx-claude' }>;
export interface Plan {
  payload: Payload;
  current(): boolean;
  consume?(): void;
}
export type Dispatch = (req: CommandRequest, row: Reservation, payload: Payload, ch: number, finish: ChatOutcome) => () => void;

const qualified = 'installed-qualified';
/** The key of a command: the decimal controller epoch it was sent under, a colon and a random nonce. */
const keyOf = (key: string, epoch: number) => key.startsWith(epoch + ':') && /^\d+:[\w-]{16,}$/.test(key);

function literal(req: CommandRequest): Plan | Reply {
  const { key, epoch, body, feed } = req;
  const { content, clientCapabilities: caps } = body;
  if (Object.keys(body).some(k => k !== 'content' && k !== 'clientCapabilities') ||
      (caps !== undefined && (!caps || typeof caps !== 'object' || Object.keys(caps).length !== 1 ||
        !('serverToolApproval' in caps) || typeof caps.serverToolApproval !== 'boolean')) ||
      typeof content !== 'string' || !content.trim() || /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(content)) {
    return refuse(400, 'invalid-message');
  }
  if (!keyOf(key, epoch)) return refuse(409, 'stale-epoch');
  return {
    payload: { t: 'sx.input', inputId: key, text: content },
    current: () => feed.capabilities?.literalInput === qualified && feed.capabilities.readyForInput === true,
  };
}

export function createCommands(clock: BrokerClock, store: CommandStore,
  broker: Pick<RemoteBroker, 'mutateChat'>, dispatch: Dispatch) {
  const admitting = new WeakSet<CommandRequest['feed']>();
  const changing = new WeakSet<CommandRequest['feed']>();
  return async (req: CommandRequest): Promise<Reply> => {
    const { view, session, feed, revision, epoch, key, body, signal } = req;
    const { approval } = req;
    if (req.change) return changeClaude(req, clock, store, broker, admitting, changing);
    if (approval && !validAnswer(body)) return refuse(400, 'invalid-decision');
    if (approval && !keyOf(key, epoch)) return refuse(409, 'stale-epoch');
    // Check control before touching an offer. mutateChat checks it again at dispatch.
    if (approval && feed.controllerEpoch?.() !== epoch) return refuse(403, 'not-controller');
    const input = approval ? undefined : literal(req);
    if (input && 'status' in input) return input;
    const target = approval ? [approval.approvalId, body.decision, body.argsDigest, body.answers]
      : [body.content, body.clientCapabilities];
    // A site session holds a bounded share of answer reservations.
    const row = store.reserve(view, approval ? 'sx.permission' : 'sx.input', key, [epoch, revision, ...target], clock.now(),
      approval ? session.siteSessionId : undefined);
    const noteUse = ({ status, reason, receipt }: Reply) => {
      if (!approval || receipt) return;
      const retryable = status === 403 || reason === 'reacquire-control' || reason === 'not-ready' || reason === 'busy' ||
        (status === 503 && reason === 'unavailable');
      if (!retryable) feed.noteUse(approval.approvalId, clock.now());
    };
    if ('status' in row) {
      noteUse(row);
      return row;
    }
    const reject = (error: Reply) => {
      noteUse(error);
      const claimed = !!row.claim;
      const result = store.complete(row, error);
      // Nothing left: every view of the session instance may offer the request again, once.
      if (claimed) {
        feed.restore(clock.now());
        store.restore(view, clock.now());
      }
      return result;
    };
    // Do not queue a second prompt behind a slow intent, even with another nonce.
    if (changing.has(feed) || feed.claudeBusy) return reject(refuse(409, 'busy'));
    if (admitting.has(feed)) return reject(refuse(409, 'in-progress'));
    const caps = feed.capabilities;
    if (!caps || caps.structuredDeltas !== qualified) return reject(refuse(503, 'feed-unavailable'));
    if (input && caps.literalInput !== qualified) return reject(refuse(503, 'literal-unavailable'));
    if (feed.needsFreshControl(epoch)) return reject(refuse(409, 'reacquire-control'));
    const plan = input ?? permission(req, store, row, () => clock.now());
    if ('status' in plan) return reject(plan);
    const { payload } = plan;
    const current = () => !signal.aborted && !feed.closed && !feed.onDelivery && feed.reason === 'live' &&
      !feed.needsFreshControl(epoch) && feed.capabilities === caps && caps.revision === revision && feed.sid === view.sid &&
      (approval !== undefined || feed.pending(clock.now()).length === 0) && plan.current();
    if (!current()) return reject(refuse(409, 'not-ready'));
    // Account for escaping and the complete envelope before reserving any wire sequence.
    const byteCount = recordLength({ ...payload, sid: view.sid, ch: Number.MAX_SAFE_INTEGER,
      v: 1, s: Number.MAX_SAFE_INTEGER });
    if (byteCount > 8192) return reject(refuse(413, 'too-large'));
    const id = approval ? { approvalId: approval.approvalId } : { inputId: key };
    admitting.add(feed);
    let armed = false;
    try {
      const status = await broker.mutateChat(session, view, {
        epoch, byteCount, payload, current, ...(approval ? { approvalId: approval.approvalId } : {}),
        dispatch: (ch, finish) => {
          const lost = dispatch(req, row, payload, ch, finish);
          plan.consume?.();
          if (approval && !row.reply) store.complete(row, { status: 202, receipt: { ...id, disposition: 'pending' } });
          armed = true;
          return lost;
        },
      });
      if (status !== 202) {
        return reject(refuse(status, status === 403 ? 'not-controller' : status === 413 ? 'too-large' : 'unavailable'));
      }
      return row.reply ?? store.complete(row, { status, receipt: { ...id, disposition: 'pending' } });
    } catch {
      if (!armed) return reject(refuse(503, 'unavailable'));
      return row.reply ?? store.complete(row, { status: 200, receipt: { ...id, disposition: 'uncertain' } });
    } finally {
      admitting.delete(feed);
    }
  };
}

async function changeClaude(req: CommandRequest, clock: BrokerClock, store: CommandStore,
  broker: Pick<RemoteBroker, 'mutateChat'>, admitting: WeakSet<CommandRequest['feed']>,
  changing: WeakSet<CommandRequest['feed']>): Promise<Reply> {
  const { session, view, feed, epoch, revision, key, body, signal } = req;
  if (!isClaudeAction(body)) return refuse(400, 'invalid-body');
  const action: ClaudeAction = 'model' in body ? { revision: body.revision, model: body.model,
    allowReread: body.allowReread ?? false } : body;
  const payload = { t: 'x-sx-claude', kind: 'order', orderId: key, capRevision: revision, action } as const;
  const keyEpoch = Number(key.split(':', 1)[0]);
  if (!isClaudeFrame({ ...payload, v: 1, s: 1, ch: 2, sid: view.sid, epoch: keyEpoch, grantExpiresAtMs: 1 }, 'site-to-station')) {
    return refuse(400, 'invalid-request');
  }
  if (keyEpoch !== epoch) return refuse(409, 'stale');
  const target = 'inspect' in action ? ['inspect'] : 'model' in action
    ? [action.revision, 'model', action.model, action.allowReread] : [action.revision, 'level', action.level];
  const row = store.reserve(view, 'sx.claude', key, [epoch, revision, ...target], clock.now(), session.siteSessionId);
  if ('status' in row) return row;
  const reject = (status: Parameters<typeof refuse>[0], reason: string) => {
    row.completedAt = clock.now();
    return store.complete(row, refuse(status, reason));
  };
  if (admitting.has(feed) || changing.has(feed) || feed.claudeBlock) return reject(409, 'busy');
  if (feed.controllerEpoch?.() !== epoch) return reject(403, 'not-controller');
  const caps = feed.capabilities;
  if (caps?.structuredDeltas !== qualified) return reject(503, 'feed-unavailable');
  if (feed.needsFreshControl(epoch)) return reject(409, 'reacquire-control');
  if (caps.revision !== revision) return reject(409, 'stale');
  const value = feed.claudeChoice;
  if (!value || (value.availability !== 'inspect' && value.availability !== 'ready')) return reject(409, 'not-ready');
  const currentModel = value.current.model;
  const model = 'model' in action ? value.choices.find(choice => choice.id === action.model) : undefined;
  if (!('inspect' in action)) {
    if (value.availability !== 'ready' || value.revision !== action.revision) return reject(409, 'stale');
    if ('model' in action ? currentModel?.id === action.model : value.current.level?.token === action.level) {
      return reject(409, 'unchanged');
    }
    if ('model' in action ? !model : !value.choices.find(choice => choice.id === currentModel?.id)
        ?.levels.some(level => level.token === action.level)) return reject(409, 'stale');
  }
  const current = () => !signal.aborted && !feed.closed && feed.reason === 'live' && feed.sid === view.sid &&
    feed.capabilities === caps && !feed.needsFreshControl(epoch) && feed.controllerEpoch?.() === epoch &&
    !feed.claudeBlock && feed.claudeChoice === value;
  if (!current()) return reject(409, 'not-ready');
  changing.add(feed);
  try {
    const status = await broker.mutateChat(session, view, {
      payload, epoch, current, byteCount: 1,
      dispatch: (_ch, finish, release) => trackClaude(clock, store, feed, row, key, action, model?.name, currentModel?.name, finish, release),
    });
    return row.reply ?? (status === 202 ? reject(503, 'unavailable') :
      reject(status, status === 403 ? 'not-controller' : status === 409 ? 'busy' : 'unavailable'));
  } catch {
    return row.reply ?? reject(503, 'unavailable');
  } finally {
    changing.delete(feed);
  }
}
