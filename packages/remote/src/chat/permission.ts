import type { CommandRequest } from '../server/chat-command-routes.ts';
import type { Plan } from './commands.ts';
import { refuse, type CommandStore, type Reply, type Reservation } from './reservations.ts';

export function validDecision({ decision, argsDigest, ...rest }: CommandRequest['body']) {
  return Object.keys(rest).length === 0 && (decision === 'allow-once' || decision === 'allow-always' ||
    decision === 'deny') && typeof argsDigest === 'string' && /^[a-f0-9]{64}$/.test(argsDigest);
}

export function permission(req: CommandRequest, store: CommandStore, row: Reservation, now: () => number): Plan | Reply {
  const { feed, body: { decision, argsDigest }, approval } = req;
  if (!approval || typeof argsDigest !== 'string' ||
      (decision !== 'allow-once' && decision !== 'allow-always' && decision !== 'deny')) {
    return refuse(400, 'invalid-decision');
  }
  const { approvalId, messageId } = approval;
  const caps = feed.capabilities;
  if (caps?.permissionResponse !== 'installed-qualified' || caps.completePermissionContext !== 'installed-qualified') {
    return refuse(503, 'permission-unavailable');
  }
  const find = () => feed.pending(now()).find(p => p.approvalId === approvalId);
  const item = find();
  if (!item?.requestId || item.entry.event.streamId !== messageId) return refuse(409, 'stale-request');
  const { requestId, entry } = item;
  const { displayId, toolCallId, toolName, detail, target, scope, expiresAt } = entry.event.data;
  if (typeof displayId !== 'string' || ![displayId, toolCallId, toolName, detail, target, scope].every(
    field => typeof field === 'string' && field.trim().length > 0) ||
    typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || entry.event.data.argsDigest !== argsDigest) {
    return refuse(409, 'incomplete-request');
  }
  if (!store.claim(row, messageId, displayId, requestId)) return refuse(409, 'already-claimed');
  return {
    payload: { t: 'sx.permission', requestId, argsDigest, decision },
    current: () => find() === item && item.requestId === requestId && item.entry === entry &&
      entry.event.streamId === messageId && entry.event.data.displayId === displayId &&
      entry.event.data.toolCallId === toolCallId && entry.event.data.toolName === toolName &&
      entry.event.data.detail === detail && entry.event.data.scope === scope && entry.event.data.target === target &&
      entry.event.data.argsDigest === argsDigest && entry.event.data.expiresAt === expiresAt && now() < expiresAt,
    consume: () => {
      delete item.requestId;
      delete item.approvalId;
    },
  };
}
