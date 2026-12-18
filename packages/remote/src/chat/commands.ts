import type { ChatOutcome, RemoteBroker } from '../broker/broker.ts';
import type { CommandRequest } from '../server/chat-command-routes.ts';
import type { BrokerClock } from '../broker/protocol.ts';
import { recordLength } from '../server/jcs-wire.ts';
import { refuse, type CommandStore, type Reply, type Reservation } from './reservations.ts';

type Input = { t: 'sx.input'; inputId: string; text: string };
export type Payload = Input;
export interface Plan {
  payload: Payload;
  current(): boolean;
}
export type Dispatch = (req: CommandRequest, row: Reservation, payload: Payload, ch: number, finish: ChatOutcome) => void;

const qualified = 'installed-qualified';
function literal(req: CommandRequest): Plan | Reply {
  const { key, epoch, body, feed } = req;
  const { content, clientCapabilities: caps } = body;
  if (Object.keys(body).some(k => k !== 'content' && k !== 'clientCapabilities') ||
      (caps !== undefined && (!caps || typeof caps !== 'object' || Object.keys(caps).length !== 1 ||
        !('serverToolApproval' in caps) || typeof caps.serverToolApproval !== 'boolean')) ||
      typeof content !== 'string' || !content.trim() || /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(content)) {
    return refuse(400, 'invalid-message');
  }
  if (!key.startsWith(epoch + ':') || !/^\d+:[\w-]{16,}$/.test(key)) return refuse(409, 'stale-epoch');
  if (feed.capabilities?.literalInput !== qualified) return refuse(503, 'literal-unavailable');
  return {
    payload: { t: 'sx.input', inputId: key, text: content },
    current: () => feed.capabilities?.literalInput === qualified && feed.capabilities.readyForInput === true,
  };
}

export function createCommands(clock: BrokerClock, store: CommandStore,
  broker: Pick<RemoteBroker, 'mutateChat'>, dispatch: Dispatch) {
  return async (req: CommandRequest): Promise<Reply> => {
    const { view, session, feed, revision, epoch, key, body, signal } = req;
    if (req.approval) return refuse(503, 'permission-unavailable');
    const plan = literal(req);
    if ('status' in plan) return plan;
    const { payload } = plan;
    const row = store.reserve(view, payload.t, key, [epoch, revision, body.content, body.clientCapabilities], clock.now());
    if ('status' in row) return row;
    const reject = (error: Reply) => store.complete(row, error);
    const caps = feed.capabilities;
    if (!caps || caps.structuredDeltas !== qualified) return reject(refuse(503, 'feed-unavailable'));
    const current = () => !signal.aborted && !feed.closed && feed.reason === 'live' &&
      feed.capabilities === caps && caps.revision === revision && feed.sid === view.sid &&
      feed.pending(clock.now()).length === 0 && plan.current();
    if (!current()) return reject(refuse(409, 'not-ready'));
    // Account for escaping and the complete envelope before reserving any wire sequence.
    const byteCount = recordLength({ ...payload, sid: view.sid, ch: Number.MAX_SAFE_INTEGER,
      v: 1, s: Number.MAX_SAFE_INTEGER });
    if (byteCount > 8192) return reject(refuse(413, 'too-large'));
    const status = await broker.mutateChat(session, view, {
      epoch, byteCount, operation: 'sx-input', current,
      dispatch: (ch, finish) => dispatch(req, row, payload, ch, finish),
    });
    if (status !== 202) return reject(refuse(status, status === 403 ? 'not-controller' : 'unavailable'));
    return row.reply ?? store.complete(row, { status, receipt: { inputId: key, disposition: 'pending' } });
  };
}
