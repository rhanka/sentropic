import type { CommandRequest } from '../server/chat-command-routes.ts';
import { fromHttpDecision } from './decisions.ts';
import type { Plan } from './commands.ts';
import { refuse, type CommandStore, type Reply, type Reservation } from './reservations.ts';

/** The opaque handle of a card: 24 random bytes in base64url. */
const handle = /^[A-Za-z0-9_-]{32}$/;

/** The words of a person, by the grammar of the link: no control character but a tab and a line feed. */
const unfit = /[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u;

interface Answer { readonly options: number[]; readonly words?: string }

/** The answer to one question (spec 7.6): the places of its options, each once, or own words alone. */
function isAnswer(value: unknown): value is Answer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { options, words, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !Array.isArray(options)) return false;
  if (words !== undefined) return options.length === 0 && typeof words === 'string' && words.trim() !== '' && !unfit.test(words);
  return options.length > 0 && options.length <= 16 && new Set(options).size === options.length &&
    options.every(place => Number.isSafeInteger(place) && place >= 0 && place <= 63);
}

/** One answer for each question, four at most. The workstation compares them with the request itself. */
const complete = (value: unknown) => Array.isArray(value) && value.length > 0 && value.length <= 4 && value.every(isAnswer);

/** The body of the answers route: `{ approvalId, argsDigest, decision, answers? }`, nothing else. */
export function validAnswer({ approvalId, decision, argsDigest, answers, ...rest }: CommandRequest['body']) {
  return Object.keys(rest).length === 0 && typeof approvalId === 'string' && handle.test(approvalId) &&
    fromHttpDecision(decision) !== undefined && typeof argsDigest === 'string' && /^[a-f0-9]{64}$/.test(argsDigest) &&
    (answers === undefined || (decision === 'allow-once' && complete(answers)));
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
  const choice = answers === undefined ? {} : { answers: answers as Answer[] };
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
