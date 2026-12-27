import type { CommandRequest } from '../server/chat-command-routes.ts';
import { fromHttpDecision } from './decisions.ts';
import type { Plan } from './commands.ts';
import { refuse, type CommandStore, type Reply, type Reservation } from './reservations.ts';

/** The opaque handle of a card: 24 random bytes in base64url. */
const handle = /^[A-Za-z0-9_-]{32}$/;

/**
 * One option of one question. The first step carries no words and no several choices
 * (spec 7.6): the grammar reserves them, the workstation refuses them, the site sends none.
 */
function oneOption(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const [entry] = value as unknown[];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { options, ...rest } = entry as Record<string, unknown>;
  return Object.keys(rest).length === 0 && Array.isArray(options) && options.length === 1 &&
    Number.isSafeInteger(options[0]) && options[0] >= 0 && options[0] <= 63;
}

/** The body of the answers route: `{ approvalId, argsDigest, decision, answers? }`, nothing else. */
export function validAnswer({ approvalId, decision, argsDigest, answers, ...rest }: CommandRequest['body']) {
  return Object.keys(rest).length === 0 && typeof approvalId === 'string' && handle.test(approvalId) &&
    fromHttpDecision(decision) !== undefined && typeof argsDigest === 'string' && /^[a-f0-9]{64}$/.test(argsDigest) &&
    (answers === undefined || (decision === 'allow-once' && oneOption(answers)));
}

export function permission(req: CommandRequest, store: CommandStore, row: Reservation, now: () => number): Plan | Reply {
  const { feed, body: { argsDigest, answers }, approval } = req;
  const decision = fromHttpDecision(req.body.decision);
  if (!approval || typeof argsDigest !== 'string' || !decision) {
    return refuse(400, 'invalid-decision');
  }
  const { approvalId } = approval;
  const caps = feed.capabilities;
  if (caps?.permissionResponse !== 'installed-qualified' || caps.completePermissionContext !== 'installed-qualified') {
    return refuse(503, 'permission-unavailable');
  }
  const find = () => feed.pending(now()).find(p => p.approvalId === approvalId);
  const item = find();
  // Another view holds the claim. Its answer may still be in flight or fail before dispatch.
  if (!item && feed.pending(now()).some(p => p.held === approvalId)) return refuse(409, 'already-claimed');
  if (!item?.requestId) return refuse(409, 'stale-request');
  const { requestId, entry, deadline } = item;
  const messageId = entry.event.streamId;
  const { displayId, toolCallId, toolName, detail, target, scope, expiresAt } = entry.event.data;
  if (typeof displayId !== 'string' || ![displayId, toolCallId, toolName, detail, target, scope].every(
    field => typeof field === 'string' && field.trim().length > 0) ||
    typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || entry.event.data.argsDigest !== argsDigest) {
    return refuse(409, 'incomplete-request');
  }
  // Display closure frees the live slot. The native request stays fenced across views.
  const claim = store.claim(row, { messageId, displayId, requestId, until: item.until }, now());
  if (claim === 'taken') return refuse(409, 'already-claimed');
  if (claim === 'full') return refuse(503, 'capacity');
  const choice = answers === undefined ? {} : { answers: answers as { options: number[] }[] };
  return {
    payload: { t: 'sx.permission', requestId, argsDigest, decision, ...choice },
    current: () => store.owns(row) && find() === item && item.requestId === requestId && item.entry === entry &&
      entry.event.streamId === messageId && entry.event.data.displayId === displayId &&
      entry.event.data.toolCallId === toolCallId && entry.event.data.toolName === toolName &&
      entry.event.data.detail === detail && entry.event.data.scope === scope && entry.event.data.target === target &&
      entry.event.data.argsDigest === argsDigest && entry.event.data.expiresAt === expiresAt &&
      now() < expiresAt && now() < deadline,
    consume: () => feed.withdraw(item),
  };
}
