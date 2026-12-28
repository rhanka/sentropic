import type { ChatMutation, ChatOutcome, RemoteBroker } from '../broker/broker.ts';
import type { CommandRequest } from '../server/chat-command-routes.ts';
import type { BrokerClock } from '../broker/protocol.ts';
import { recordLength } from '../server/jcs-wire.ts';
import { permission, validAnswer } from './permission.ts';
import { refuse, type CommandStore, type Reply, type Reservation } from './reservations.ts';

export type Payload = ChatMutation['payload'];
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
  return async (req: CommandRequest): Promise<Reply> => {
    const { view, session, feed, revision, epoch, key, body, signal } = req;
    const { approval } = req;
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
      const retryable = status === 403 || reason === 'reacquire-control' || reason === 'not-ready' ||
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
