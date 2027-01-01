/**
 * Decision-dossier return flow, contracts C5 + C6.1: the option binding against
 * the ledger's release/question map and the pure supersede reducer. Moved from
 * rhanka/h2a #1199/#1204.
 *
 * Pure and browser-safe: imports only the sibling grammar module (no `node:`,
 * no hono, no zod).
 */

import { decisionAnswerDedupeKey, PAGES_VIA, type PagesComment } from './envelope.js';
import { parseResponseLine } from './response-line.js';

/** One dossier question of one release; the question map keeps `trackDecisionId` (W-4/C9). */
export interface DossierQuestion {
  code: string;
  questionId: string;
  trackDecisionId: string | null;
  proof: string;
  options: { code: string; optionId: string }[];
}

/** The registration's release/question map (C2), reduced to what binding reads. */
export interface DossierLedger {
  federation: string;
  workspaceRef: string;
  currentReleaseId: string;
  requester: { instance: string; h2aSessionId: string };
  releases: { releaseId: string; questions: DossierQuestion[] }[];
  otherComments?: number;
}

export type DecisionBinding = 'bound' | 'stale-release' | 'unknown-release' | 'unknown-code' | 'unanswered' | 'archived';

/** One bound (or deliberately unbound) decision inside a `decision-answer` body (C7). */
export interface DecisionAnswerDecision {
  code: string;
  optionCode: string | null;
  questionId: string | null;
  optionId: string | null;
  trackDecisionId: string | null;
  note: string | null;
  binding: DecisionBinding;
  proof: 'claim-ok' | 'native-required';
}

/**
 * C5: an option binds only on the ledger's current release (G1 proven by the recorded
 * fixtures 1–2, where `threadReleaseId === witness.publishedReleaseId`); anything else
 * carries no option. Strict order: archived → stale/unknown-release → unknown-code →
 * unanswered → bound. The question map keeps `trackDecisionId` (W-4/C9).
 */
export function bindDecisions(ledger: DossierLedger, comment: PagesComment): DecisionAnswerDecision[] {
  const attribution = comment.attribution as { variant?: string } | null | undefined;
  if (comment.via === 'pages-import' || attribution?.variant === 'unknown') return [];
  const release = ledger.releases.find(r => r.releaseId === ledger.currentReleaseId);
  const choice = comment.choice;
  if (choice && (comment.via !== PAGES_VIA ||
      !attribution || typeof attribution !== 'object' || !Object.hasOwn(attribution, 'variant') ||
      (attribution.variant !== 'human' && attribution.variant !== 'ai'))) return [];
  const threadRelease = ledger.releases.find(r => r.releaseId === comment.threadReleaseId);
  const structuredQuestion = choice && (threadRelease?.questions.find(q => q.questionId === choice.question)
    ?? release?.questions.find(q => q.questionId === choice.question));
  if (choice && !structuredQuestion) return [];
  const selected = choice && choice.options.length === 1
    ? structuredQuestion?.options.find(o => o.optionId === choice.options[0]) : undefined;
  const separator = choice ? comment.body.indexOf("\n\n") : -1;
  const note = separator < 0 ? null : comment.body.slice(separator + 2) || null;
  const answers = structuredQuestion
    ? [{ code: structuredQuestion.code, option: selected?.code ?? null, note }]
    : parseResponseLine(comment.body);
  return answers.map(answer => {
    const question = structuredQuestion ?? release?.questions.find(q => q.code === answer.code);
    const option = choice ? selected : answer.option === null ? undefined : question?.options.find(o => o.code === answer.option);
    const binding: DecisionBinding = comment.archived === true ? 'archived'
      : comment.threadReleaseId === null || comment.threadReleaseId !== ledger.currentReleaseId
        ? (threadRelease ? 'stale-release' : 'unknown-release')
        : !question || (choice ? choice.options.length === 1 && !option : answer.option !== null && !option) ? 'unknown-code'
          : answer.option === null ? 'unanswered' : 'bound';
    const ref = binding === 'bound' || binding === 'unanswered' ? question : undefined;
    return {
      code: answer.code,
      optionCode: choice && binding !== 'bound' ? null : answer.option,
      questionId: ref?.questionId ?? null,
      optionId: binding === 'bound' ? option!.optionId : null,
      trackDecisionId: ref?.trackDecisionId ?? null,
      note: answer.note,
      binding,
      proof: ref?.proof === 'claim-ok' ? 'claim-ok' : 'native-required',
    };
  });
}

/** One delivered answer kept by the reducer, keyed by its dedupe key. */
export interface DeliveredAnswer {
  dedupeKey: string;
  comment: PagesComment;
  decisions: DecisionAnswerDecision[];
  state: 'deposited' | 'superseded';
}

export interface SupersedeLink {
  commentId: string;
  editedAt: string | null;
}

export interface ReduceResult {
  /** `supersedes`/`notice` for the incoming answer (C6.1); null when nothing is superseded. */
  supersedes: SupersedeLink | null;
  notice: 'edited' | 'archived' | 'newer-answer' | null;
  /** Dedupe keys of delivered answers this incoming answer supersedes. */
  supersededKeys: string[];
}

const activity = (comment: PagesComment): string => comment.editedAt ?? comment.createdAt;

/**
 * C6.1 reducer, pure over the already-delivered answers:
 * - same `commentId` with a newer `editedAt` or `archived: true` ALWAYS supersedes the
 *   prior entry of that comment, with notice `edited` | `archived` (`archived` wins,
 *   including on a re-archive — REVIEW-1204 residual carried in S2); an incoming
 *   revision NOT newer than the delivered one (out-of-order replay) does NOT supersede;
 * - a different `commentId` on the same decision code supersedes an earlier entry ONLY
 *   when both decisions are `bound`, with notice `newer-answer`; a non-bound comment
 *   never supersedes a bound answer (F-3/X1);
 * - an incoming answer that already carries a same-comment link keeps it (the
 *   single-`supersedes` field cannot express both links; the receiver rule lives in H-6).
 */
export function reduceDecisionAnswer(
  incoming: { comment: PagesComment; decisions: DecisionAnswerDecision[]; supersedes?: SupersedeLink | null; notice?: 'edited' | 'archived' | 'newer-answer' | null },
  delivered: readonly DeliveredAnswer[],
): ReduceResult {
  const comment = incoming.comment;
  const boundCodes = new Set(incoming.decisions.filter(d => d.binding === 'bound').map(d => d.code));

  // Same-comment entries: any deposited entry of this commentId carrying a different
  // dedupe key (a different revision or archive state of the same comment).
  const byActivity = (a: DeliveredAnswer, b: DeliveredAnswer) =>
    activity(a.comment) < activity(b.comment) ? -1 : activity(a.comment) > activity(b.comment) ? 1 : 0;
  const newestSame = delivered
    .filter(d => d.state === 'deposited' && d.comment.commentId === comment.commentId
      && d.dedupeKey !== decisionAnswerDedupeKey(comment))
    .sort(byActivity)
    .at(-1);

  // Helium round-2 blocking: a forward archive transition at EQUAL activity
  // (editedAt unchanged, live → archived) still supersedes — real Pages archives
  // without bumping editedAt (recorded fixture 2: editedAt null, archived true).
  // The tie-break keeps M3: a late replay that is not newer (strictly older, or equal
  // activity without the live→archived transition) supersedes nothing and must NOT
  // fall through to the cross-comment rule (Helium minor 2: a stale replay of c-1
  // must not supersede an older c-0 on the same code).
  const isNewerRevision = newestSame !== undefined && (
    activity(newestSame.comment) < activity(comment)
    || (activity(newestSame.comment) === activity(comment) && !newestSame.comment.archived && comment.archived === true));

  if (newestSame && !isNewerRevision) {
    // Stale replay of a comment whose newer revision is already delivered.
    if (incoming.supersedes) {
      return { supersedes: incoming.supersedes, notice: incoming.notice ?? null, supersededKeys: [] };
    }
    return { supersedes: null, notice: null, supersededKeys: [] };
  }
  if (newestSame) {
    const notice = comment.archived === true ? 'archived' : 'edited';
    return {
      supersedes: incoming.supersedes ?? { commentId: newestSame.comment.commentId, editedAt: newestSame.comment.editedAt },
      notice: incoming.notice ?? notice,
      supersededKeys: [newestSame.dedupeKey],
    };
  }
  if (incoming.supersedes) {
    return { supersedes: incoming.supersedes, notice: incoming.notice ?? null, supersededKeys: [] };
  }

  // Cross-comment rule: only bound codes take part, and only against bound entries (C6.1, F-3).
  if (boundCodes.size === 0) return { supersedes: null, notice: null, supersededKeys: [] };
  const older = delivered
    .filter(d => d.state === 'deposited' && d.comment.commentId !== comment.commentId
      && activity(d.comment) <= activity(comment)
      && d.decisions.some(dec => dec.binding === 'bound' && boundCodes.has(dec.code)))
    .sort(byActivity)
    .at(-1);
  if (!older) return { supersedes: null, notice: null, supersededKeys: [] };
  return {
    supersedes: { commentId: older.comment.commentId, editedAt: older.comment.editedAt },
    notice: 'newer-answer',
    supersededKeys: [older.dedupeKey],
  };
}
