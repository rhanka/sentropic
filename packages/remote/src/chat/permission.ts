import type { CommandRequest } from '../server/chat-command-routes.ts';
import {
  askedOf, MAX_CHECKED_OPTIONS, MAX_QUESTIONS, MAX_QUESTION_OPTIONS, validAnswerWords,
} from '../ui/chat/request.ts';
import type { QuestionAnswer } from '../ui/chat/request.ts';
import { fromHttpDecision } from './decisions.ts';
import type { Plan } from './commands.ts';
import { refuse, type CommandStore, type Reply, type Reservation } from './reservations.ts';

/** The opaque handle of a card: 24 random bytes in base64url. */
const handle = /^[A-Za-z0-9_-]{32}$/;

function answerEntry(entry: unknown): entry is QuestionAnswer {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { options, words, ...rest } = entry as Record<string, unknown>;
  if (Object.keys(rest).length || !Array.isArray(options) || options.length > MAX_CHECKED_OPTIONS ||
      !options.every(index => Number.isSafeInteger(index) && index >= 0 && index < MAX_QUESTION_OPTIONS) ||
      new Set(options).size !== options.length) return false;
  return options.length ? !Object.hasOwn(entry, 'words') : validAnswerWords(words);
}

function answerArray(value: unknown): value is { options: number[]; words?: string }[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= MAX_QUESTIONS && value.every(answerEntry);
}

/** The body of the answers route: `{ approvalId, argsDigest, decision, answers? }`, nothing else. */
export function validAnswer({ approvalId, decision, argsDigest, answers, ...rest }: CommandRequest['body']) {
  return Object.keys(rest).length === 0 && typeof approvalId === 'string' && handle.test(approvalId) &&
    fromHttpDecision(decision) !== undefined && typeof argsDigest === 'string' && /^[a-f0-9]{64}$/.test(argsDigest) &&
    (answers === undefined || (decision === 'allow-once' && answerArray(answers)));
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
  // A handle that another view's answer has withdrawn: the request is taken, not gone.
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
  if (toolName === 'AskUserQuestion') {
    const groups = typeof target === 'string' && askedOf(toolName, target, '', code => code)?.groups;
    if (!groups) return refuse(409, 'incomplete-request');
    if (decision === 'allow' && (!answerArray(answers) || answers.length !== groups.length ||
        !groups.every(({ multiSelect, freeText, options }, index) => {
          const answer = answers[index];
          return answer.words !== undefined ? freeText :
            (multiSelect || answer.options.length === 1) && answer.options.every(choice => choice < options.length);
        }))) return refuse(400, 'invalid-decision');
  } else if (answers !== undefined) {
    return refuse(400, 'invalid-decision');
  }
  // Display closure frees the live slot. The native request stays fenced across views.
  const claim = store.claim(row, { messageId, displayId, requestId, until: item.until }, now());
  if (claim === 'taken') return refuse(409, 'already-claimed');
  if (claim === 'full') return refuse(503, 'capacity');
  const choice = answerArray(answers) ? { answers } : {};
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
