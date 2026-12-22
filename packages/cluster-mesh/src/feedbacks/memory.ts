import { randomUUID } from 'node:crypto';
import {
  FeedbackError,
  FEEDBACKS_ERASED_ACTOR_REF,
  FEEDBACK_REASON_CODES,
  requireFeedbackActor,
  type FeedbackActorKind,
  type FeedbackAggregate,
  type FeedbackDecisionRecord,
  type FeedbackModerationText,
  type FeedbackPage,
  type FeedbackPublicText,
  type FeedbackRating,
  type FeedbackTarget,
  type FeedbackTextState,
  type FeedbackVerdict,
  type FeedbackWaitingText,
} from './contract.js';
import {
  buildFeedbackAggregate,
  decodeFeedbackCursor,
  decodeFeedbackReference,
  encodeFeedbackCursor,
  feedbackRowKey,
  feedbackTextKey,
  feedbackWaitingKey,
  isFeedbackReference,
} from './paging.js';
import type {
  FeedbackBulkEntry,
  FeedbackBulkOptions,
  FeedbackBulkResult,
  FeedbackDecideOptions,
  FeedbackPut,
  FeedbacksStorage,
} from './storage.js';

const sameTarget = (a: FeedbackTarget, b: FeedbackTarget): boolean =>
  a.app === b.app && a.kind === b.kind && a.id === b.id;

/** Stored row: the account id stays in storage only and never reaches an answer. */
type StoredRating = FeedbackRating & { readonly accountId: string };

interface StoredDecision {
  readonly target: FeedbackTarget;
  readonly accountId: string;
  readonly reference: string;
  readonly revision: number;
  readonly verdict: FeedbackVerdict;
  readonly actorKind: FeedbackActorKind;
  readonly actorRef: string;
  readonly reasonCode: FeedbackDecisionRecord['reasonCode'];
  readonly decidedAt: string;
}

const exposedRating = (row: StoredRating): FeedbackRating => Object.freeze({
  reference: row.reference,
  target: row.target,
  stars: row.stars,
  text: row.text,
  textState: row.textState,
  textRevision: row.textRevision,
  textChangedAt: row.textChangedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const exposedDecision = (record: StoredDecision): FeedbackDecisionRecord => Object.freeze({
  reference: record.reference,
  target: record.target,
  revision: record.revision,
  verdict: record.verdict,
  actorKind: record.actorKind,
  reasonCode: record.reasonCode,
  decidedAt: record.decidedAt,
});

const byNewestFirst = (a: StoredRating, b: StoredRating): number => {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  const ka = feedbackTextKey(a);
  const kb = feedbackTextKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
};

const pageOf = <T>(
  rows: readonly StoredRating[],
  limit: number,
  cursor: string | null,
  toItem: (row: StoredRating) => T,
): FeedbackPage<T> => {
  const position = cursor === null ? null : decodeFeedbackCursor(cursor);
  const ordered = [...rows].sort(byNewestFirst);
  const rest =
    position === null
      ? ordered
      : ordered.filter((row) => {
          const key = feedbackTextKey(row);
          return row.updatedAt < position.updatedAt || (row.updatedAt === position.updatedAt && key > position.id);
        });
  const page = rest.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toItem),
    nextCursor: rest.length > limit && last !== undefined ? encodeFeedbackCursor(last.updatedAt, feedbackTextKey(last)) : null,
  };
};

const isReasonCode = (value: unknown): value is FeedbackDecisionRecord['reasonCode'] =>
  value === null || value === undefined ||
  (typeof value === 'string' && (FEEDBACK_REASON_CODES as readonly string[]).includes(value));

/** In-memory adapter. The check-and-set of `put` and `decide` never awaits, so concurrent writes stay one row. */
export const createMemoryFeedbacksStorage = (): FeedbacksStorage => {
  const rows = new Map<string, StoredRating>();
  const decisions: { readonly seq: number; readonly record: StoredDecision }[] = [];
  let nextSeq = 1;

  const forTarget = (target: FeedbackTarget): StoredRating[] =>
    [...rows.values()].filter((row) => sameTarget(row.target, target));

  const findByReference = (reference: string): StoredRating | null =>
    [...rows.values()].find((row) => row.reference === reference) ?? null;

  const requireRatingCursor = (
    cursor: string | null,
    inScope: (row: StoredRating) => boolean,
  ): void => {
    if (cursor === null) return;
    const position = decodeFeedbackCursor(cursor);
    if (position === null || !isFeedbackReference(position.id)) throw new FeedbackError('invalid_cursor', 400);
    const anchor = findByReference(position.id);
    if (anchor === null || !inScope(anchor)) throw new FeedbackError('invalid_cursor', 400);
  };

  type ApplyOutcome =
    | { readonly status: 'decided'; readonly row: StoredRating }
    | { readonly status: 'stale_revision' | 'not_found' | 'invalid_entry' | 'forbidden' };

  const applyDecision = (input: {
    readonly existing: StoredRating | null;
    readonly verdict: FeedbackVerdict;
    readonly expectedRevision?: number;
    readonly expectedState?: FeedbackTextState;
    readonly actor: FeedbackDecisionActorInput;
    readonly reasonCode?: unknown;
    readonly now: string;
  }): ApplyOutcome => {
    const actor = requireFeedbackActor(input.actor);
    const existing = input.existing;
    if (!existing || existing.text === null || existing.textState === null) return { status: 'not_found' };
    if (!isReasonCode(input.reasonCode)) return { status: 'invalid_entry' };
    const selfDecision = actor.ref === existing.accountId && !(actor.kind === 'human' && actor.isModerator === true);
    if (selfDecision) return { status: 'forbidden' };
    const expectedState = input.expectedState ?? (input.expectedRevision !== undefined ? 'received' : undefined);
    if (input.expectedRevision !== undefined && input.expectedRevision !== existing.textRevision) {
      return { status: 'stale_revision' };
    }
    if (expectedState !== undefined && existing.textState !== expectedState) return { status: 'stale_revision' };
    const row: StoredRating = Object.freeze({ ...existing, textState: input.verdict, updatedAt: input.now });
    rows.set(feedbackRowKey(existing.target, existing.accountId), row);
    decisions.push({
      seq: nextSeq++,
      record: Object.freeze({
        target: existing.target,
        accountId: existing.accountId,
        reference: existing.reference,
        revision: existing.textRevision,
        verdict: input.verdict,
        actorKind: actor.kind,
        actorRef: actor.ref,
        reasonCode: (input.reasonCode as FeedbackDecisionRecord['reasonCode']) ?? null,
        decidedAt: input.now,
      }),
    });
    return { status: 'decided', row };
  };

  const settleDecision = (outcome: ApplyOutcome): FeedbackRating | null => {
    if (outcome.status === 'decided') return exposedRating(outcome.row);
    if (outcome.status === 'stale_revision') throw new FeedbackError('stale_revision', 409);
    if (outcome.status === 'forbidden') throw new FeedbackError('forbidden', 403);
    if (outcome.status === 'invalid_entry') throw new FeedbackError('invalid_decision', 400);
    return null;
  };

  type FeedbackDecisionActorInput = FeedbackDecideOptions['actor'];

  const bulkEntryOutcome = (
    entry: FeedbackBulkEntry,
    seen: ReadonlySet<string>,
    options: FeedbackBulkOptions,
  ): FeedbackBulkResult => {
    const base = { reference: entry.reference, revision: entry.revision };
    if (seen.has(entry.reference)) return { ...base, status: 'duplicate' };
    const decoded = decodeFeedbackReference(entry.reference);
    if (!decoded) return { ...base, status: 'not_found' };
    if (!Number.isInteger(entry.revision) || entry.revision < 1 || (entry.verdict !== 'approved' && entry.verdict !== 'refused')) {
      return { ...base, status: 'invalid_entry' };
    }
    const outcome = applyDecision({
      existing: findByReference(decoded),
      verdict: entry.verdict,
      expectedRevision: entry.revision,
      actor: options.actor,
      reasonCode: entry.reasonCode ?? null,
      now: options.now,
    });
    return { ...base, status: outcome.status };
  };

  return Object.freeze<FeedbacksStorage>({
    async put(input: FeedbackPut, now: string): Promise<FeedbackRating> {
      const key = feedbackRowKey(input.target, input.accountId);
      const existing = rows.get(key);
      let text = existing?.text ?? null;
      let textState: FeedbackTextState | null = existing?.textState ?? null;
      let textRevision = existing?.textRevision ?? 0;
      let textChangedAt: string | null = existing?.textChangedAt ?? null;
      if (input.text !== undefined) {
        if (input.text === null) {
          if (text !== null) textRevision += 1;
          text = null;
          textState = null;
          textChangedAt = null;
        } else if (input.text !== text) {
          text = input.text;
          textState = 'received';
          textRevision += 1;
          textChangedAt = now;
        } else if (textState === null) {
          textState = 'received';
        }
      }
      const row: StoredRating = Object.freeze({
        reference: existing?.reference ?? randomUUID(),
        target: input.target,
        accountId: input.accountId,
        stars: input.stars,
        text,
        textState: text === null ? null : textState,
        textRevision,
        textChangedAt: text === null ? null : textChangedAt,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      rows.set(key, row);
      return exposedRating(row);
    },

    async withdraw(target: FeedbackTarget, accountId: string): Promise<boolean> {
      return rows.delete(feedbackRowKey(target, accountId));
    },

    async getOwn(target: FeedbackTarget, accountId: string): Promise<FeedbackRating | null> {
      const row = rows.get(feedbackRowKey(target, accountId));
      return row === undefined ? null : exposedRating(row);
    },

    async targetOfReference(reference: string): Promise<FeedbackTarget | null> {
      if (!isFeedbackReference(reference)) return null;
      return findByReference(reference)?.target ?? null;
    },

    async aggregate(target: FeedbackTarget): Promise<FeedbackAggregate> {
      return buildFeedbackAggregate(target, forTarget(target));
    },

    async listApproved(
      target: FeedbackTarget,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackPublicText>> {
      requireRatingCursor(page.cursor, (row) => sameTarget(row.target, target));
      const approved = forTarget(target).filter((row) => row.text !== null && row.textState === 'approved');
      return pageOf(approved, page.limit, page.cursor, (row) =>
        Object.freeze({ stars: row.stars, text: row.text as string, updatedAt: row.updatedAt }),
      );
    },

    async listForModeration(
      target: FeedbackTarget,
      state: FeedbackTextState,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackModerationText>> {
      requireRatingCursor(page.cursor, (row) => sameTarget(row.target, target));
      const selected = forTarget(target).filter((row) => row.text !== null && row.textState === state);
      return pageOf(selected, page.limit, page.cursor, (row) =>
        Object.freeze({
          reference: row.reference,
          target: row.target,
          stars: row.stars,
          text: row.text,
          textState: row.textState as FeedbackTextState,
          revision: row.textRevision,
          changedAt: row.textChangedAt,
          updatedAt: row.updatedAt,
        }),
      );
    },

    async listWaiting(
      app: string,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackWaitingText>> {
      requireRatingCursor(page.cursor, (row) => row.target.app === app);
      const position = page.cursor === null ? null : decodeFeedbackCursor(page.cursor);
      const waiting = [...rows.values()]
        .filter((row) => row.target.app === app && row.text !== null && row.textState === 'received' && row.textChangedAt !== null)
        .sort((a, b) => {
          if (a.textChangedAt !== b.textChangedAt) return (a.textChangedAt as string) < (b.textChangedAt as string) ? -1 : 1;
          const ka = feedbackWaitingKey(a);
          const kb = feedbackWaitingKey(b);
          return ka < kb ? -1 : ka > kb ? 1 : 0;
        })
        .filter((row) => position === null ||
          (row.textChangedAt as string) > position.updatedAt ||
          (row.textChangedAt === position.updatedAt && feedbackWaitingKey(row) > position.id));
      const slice = waiting.slice(0, page.limit);
      const last = slice[slice.length - 1];
      return {
        items: slice.map((row) => Object.freeze({
          reference: row.reference,
          target: row.target,
          text: row.text as string,
          revision: row.textRevision,
          changedAt: row.textChangedAt as string,
        })),
        nextCursor: waiting.length > page.limit && last !== undefined
          ? encodeFeedbackCursor(last.textChangedAt as string, feedbackWaitingKey(last))
          : null,
      };
    },

    async decide(
      target: FeedbackTarget,
      accountId: string,
      decision: FeedbackVerdict,
      now: string,
      options: FeedbackDecideOptions = {},
    ): Promise<FeedbackRating | null> {
      const existing = rows.get(feedbackRowKey(target, accountId)) ?? null;
      if (!existing || existing.text === null) return null;
      if (!options.actor) throw new FeedbackError('invalid_decision', 400);
      return settleDecision(applyDecision({
        existing,
        verdict: decision,
        expectedRevision: options.expectedRevision,
        expectedState: options.expectedState,
        actor: options.actor,
        reasonCode: options.reasonCode ?? null,
        now,
      }));
    },

    async decideByReference(
      reference: string,
      decision: FeedbackVerdict,
      now: string,
      options: FeedbackDecideOptions = {},
    ): Promise<FeedbackRating | null> {
      const existing = isFeedbackReference(reference) ? findByReference(reference) : null;
      if (!existing || existing.text === null) return null;
      if (!options.actor) throw new FeedbackError('invalid_decision', 400);
      return settleDecision(applyDecision({
        existing,
        verdict: decision,
        expectedRevision: options.expectedRevision,
        expectedState: options.expectedState,
        actor: options.actor,
        reasonCode: options.reasonCode ?? null,
        now,
      }));
    },

    async decideBulk(
      entries: readonly FeedbackBulkEntry[],
      options: FeedbackBulkOptions,
    ): Promise<readonly FeedbackBulkResult[]> {
      if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) throw new FeedbackError('invalid_decision', 400);
      if (entries.length > options.maxEntries) throw new FeedbackError('batch_too_large', 400);
      requireFeedbackActor(options.actor);
      const seen = new Set<string>();
      return entries.map((entry) => {
        const result = bulkEntryOutcome(entry, seen, options);
        seen.add(entry.reference);
        return Object.freeze(result);
      });
    },

    async listDecisions(
      filter: { readonly app: string; readonly target?: FeedbackTarget; readonly reference?: string },
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackDecisionRecord>> {
      const position = page.cursor === null ? null : decodeFeedbackCursor(page.cursor);
      if (position !== null) {
        if (!/^\d+$/.test(position.id)) throw new FeedbackError('invalid_cursor', 400);
        const anchor = decisions.find((entry) => entry.seq === Number(position.id));
        if (!anchor || anchor.record.target.app !== filter.app) throw new FeedbackError('invalid_cursor', 400);
      }
      const selected = decisions
        .filter((entry) => entry.record.target.app === filter.app &&
          (filter.target === undefined || sameTarget(entry.record.target, filter.target)) &&
          (filter.reference === undefined || entry.record.reference === filter.reference))
        .sort((a, b) => b.seq - a.seq)
        .filter((entry) => position === null ||
          entry.record.decidedAt < position.updatedAt ||
          (entry.record.decidedAt === position.updatedAt && entry.seq < Number(position.id)));
      const slice = selected.slice(0, page.limit);
      const last = slice[slice.length - 1];
      return {
        items: slice.map((entry) => exposedDecision(entry.record)),
        nextCursor: selected.length > page.limit && last !== undefined
          ? encodeFeedbackCursor(last.record.decidedAt, String(last.seq))
          : null,
      };
    },

    async eraseAccount(accountId: string): Promise<number> {
      let deleted = 0;
      for (const [key, row] of rows) {
        if (row.accountId === accountId) {
          rows.delete(key);
          deleted += 1;
        }
      }
      for (let i = decisions.length - 1; i >= 0; i -= 1) {
        const entry = decisions[i];
        if (!entry) continue;
        if (entry.record.accountId === accountId) {
          decisions.splice(i, 1);
        } else if (entry.record.actorRef === accountId) {
          decisions[i] = { seq: entry.seq, record: Object.freeze({ ...entry.record, actorRef: FEEDBACKS_ERASED_ACTOR_REF }) };
        }
      }
      return deleted;
    },
  });
};
