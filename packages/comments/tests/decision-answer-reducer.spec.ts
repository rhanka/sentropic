import { describe, expect, it } from 'vitest';

import recorded1 from './fixtures/return-flow/artifacts_comments_list.recorded.json';
import recorded2 from './fixtures/return-flow/artifacts_comments_list.recorded-2.json';
import {
  bindDecisions,
  decisionAnswerDedupeKey,
  reduceDecisionAnswer,
  type DeliveredAnswer,
  type PagesComment,
} from '../src/decision-answer/index.js';
import { comment, ledger, release } from './decision-answer-envelope.spec.js';

const T0 = Date.parse('2026-12-19T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

describe('C6.1 reducer (from h2a #1199/#1204, F-2/F-3)', () => {
  const delivered = (c: PagesComment, state: 'deposited' | 'superseded' = 'deposited'): DeliveredAnswer => ({
    dedupeKey: decisionAnswerDedupeKey(c),
    comment: c,
    decisions: bindDecisions(ledger(), c),
    state,
  });

  it('an edit after delivery supersedes its own delivered original with notice edited (F-2)', () => {
    const original = comment('c-1', T0, { body: 'D1 A · D2 B' });
    const edit = comment('c-1', T0, { editedAt: iso(T0 + 400_000), body: 'D1 B · D2 B' });
    const result = reduceDecisionAnswer({ comment: edit, decisions: bindDecisions(ledger(), edit) }, [delivered(original)]);
    expect(result.supersedes).toStrictEqual({ commentId: 'c-1', editedAt: null });
    expect(result.notice).toBe('edited');
    expect(result.supersededKeys).toStrictEqual([decisionAnswerDedupeKey(original)]);
  });

  it('an archive after delivery supersedes with notice archived; a re-archive keeps archived', () => {
    const original = comment('c-2', T0, { body: 'Noted, thanks.' });
    const archived = comment('c-2', T0, { editedAt: iso(T0 + 1_000_000), archived: true });
    const result = reduceDecisionAnswer({ comment: archived, decisions: bindDecisions(ledger(), archived) }, [delivered(original)]);
    expect(result.supersedes).toStrictEqual({ commentId: 'c-2', editedAt: null });
    expect(result.notice).toBe('archived');
    // Re-archive of an already-archived comment still reports archived (REVIEW-1204 residual).
    const reArchived = comment('c-2', T0, { editedAt: iso(T0 + 2_000_000), archived: true });
    const again = reduceDecisionAnswer({ comment: reArchived, decisions: bindDecisions(ledger(), reArchived) }, [delivered(archived)]);
    expect(again.notice).toBe('archived');
  });

  it('a comment that binds no option never supersedes a bound answer (F-3/X1)', () => {
    const bound = comment('c-own-1', T0, { body: 'D1 A · D2 B' });
    const others = [
      comment('c-stale', T0 + 30_000, { body: 'D1 B', threadReleaseId: 'rel-0' }),
      comment('c-unanswered', T0 + 35_000, { body: 'D2 —' }),
      comment('c-prose', T0 + 40_000, { body: 'Thanks, this reads well.' }),
      comment('c-arch', T0 + 50_000, { body: 'D1 B', archived: true }),
    ];
    for (const other of others) {
      const result = reduceDecisionAnswer({ comment: other, decisions: bindDecisions(ledger(), other) }, [delivered(bound)]);
      expect(result.supersedes, other.commentId).toBeNull();
      expect(result.notice, other.commentId).toBeNull();
      expect(result.supersededKeys, other.commentId).toStrictEqual([]);
    }
    // A later bound answer on the same code still supersedes the bound one (C6 unchanged).
    const newer = comment('c-own-3', T0 + 600_000, { body: 'D1 B' });
    const result = reduceDecisionAnswer({ comment: newer, decisions: bindDecisions(ledger(), newer) }, [delivered(bound)]);
    expect(result.supersedes).toStrictEqual({ commentId: 'c-own-1', editedAt: null });
    expect(result.notice).toBe('newer-answer');
    expect(result.supersededKeys).toStrictEqual([decisionAnswerDedupeKey(bound)]);
  });

  it('a late replay of an unedited comment does not supersede a newer deposited edit (Helium M3)', () => {
    const original = comment('c-1', T0, { body: 'D1 A · D2 B' });
    const edit = comment('c-1', T0, { editedAt: iso(T0 + 400_000), body: 'D1 B · D2 B' });
    // The edit is delivered first.
    const deliveredEdit = delivered(edit);
    // Then a late replay of the original (unedited) comment arrives — it must NOT supersede the newer edit.
    const replay = reduceDecisionAnswer(
      { comment: original, decisions: bindDecisions(ledger(), original) },
      [deliveredEdit],
    );
    expect(replay.supersedes).toBeNull();
    expect(replay.notice).toBeNull();
    expect(replay.supersededKeys).toStrictEqual([]);
  });

  it('a same-timestamp archive (editedAt unchanged, live → archived) supersedes with notice archived (Helium round-2 blocking)', () => {
    // Real Pages archives without bumping editedAt (recorded fixture 2: editedAt null, archived true).
    const original = comment('c-1', T0, { body: 'D1 A · D2 B' });
    const archived = comment('c-1', T0, { archived: true }); // same createdAt, editedAt still null
    expect(decisionAnswerDedupeKey(original)).not.toBe(decisionAnswerDedupeKey(archived));
    const result = reduceDecisionAnswer(
      { comment: archived, decisions: bindDecisions(ledger(), archived) },
      [delivered(original)],
    );
    expect(result.supersedes).toStrictEqual({ commentId: 'c-1', editedAt: null });
    expect(result.notice).toBe('archived');
    expect(result.supersededKeys).toStrictEqual([decisionAnswerDedupeKey(original)]);
  });

  it('a same-timestamp archive with editedAt set (T1 → T1, live → archived) also supersedes', () => {
    const t1 = iso(T0 + 400_000);
    const original = comment('c-1', T0, { editedAt: t1, body: 'D1 A' });
    const archived = comment('c-1', T0, { editedAt: t1, archived: true });
    const result = reduceDecisionAnswer(
      { comment: archived, decisions: bindDecisions(ledger(), archived) },
      [delivered(original)],
    );
    expect(result.supersedes).toStrictEqual({ commentId: 'c-1', editedAt: t1 });
    expect(result.notice).toBe('archived');
    expect(result.supersededKeys).toStrictEqual([decisionAnswerDedupeKey(original)]);
  });

  it('a stale replay does not fall through to the cross-comment rule (Helium minor 2)', () => {
    // c-0 (D1 A) is deposited. c-1 is edited to D2 B and delivered. Then a late
    // replay of the ORIGINAL unedited c-1 (D1 A) arrives — it must not supersede c-0.
    const c0 = comment('c-0', T0, { body: 'D1 A' });
    const c1Original = comment('c-1', T0 + 10_000, { body: 'D1 A' });
    const c1Edit = comment('c-1', T0 + 10_000, { editedAt: iso(T0 + 400_000), body: 'D2 B' });
    const replay = reduceDecisionAnswer(
      { comment: c1Original, decisions: bindDecisions(ledger(), c1Original) },
      [delivered(c0), delivered(c1Edit)],
    );
    expect(replay.supersedes).toBeNull();
    expect(replay.notice).toBeNull();
    expect(replay.supersededKeys).toStrictEqual([]);
  });

  it('an unrelated code does not supersede; a superseded entry is never superseded again', () => {
    const bound = comment('c-1', T0, { body: 'D1 A' });
    const unrelated = comment('c-3', T0 + 70_000, { body: 'D2 A' });
    expect(reduceDecisionAnswer({ comment: unrelated, decisions: bindDecisions(ledger(), unrelated) }, [delivered(bound)]).notice).toBeNull();
    const newer = comment('c-2', T0 + 60_000, { body: 'D1 B' });
    const alreadySuperseded = delivered(bound, 'superseded');
    expect(reduceDecisionAnswer({ comment: newer, decisions: bindDecisions(ledger(), newer) }, [alreadySuperseded]).supersededKeys).toStrictEqual([]);
  });
});

describe('recorded fixtures 1-2 (real Pages server code, test database)', () => {
  const fixtureLedger = (current: string, previous: string) => {
    const led = ledger();
    led.currentReleaseId = current;
    led.releases = [release(previous), release(current)];
    return led;
  };

  it('fixture 1: threadReleaseId equals the published releaseId (G1 proven)', () => {
    const item = recorded1.response.result.structuredContent.items[0];
    expect(item.threadReleaseId).toBe(recorded1.witness.publishedReleaseId);
    const led = fixtureLedger(recorded1.witness.publishedReleaseId, recorded1.witness.firstReleaseId);
    // The recorded body is the test string; substitute an answer line as the README allows.
    const c: PagesComment = { ...item, body: 'D1 A · D2 B' };
    expect(bindDecisions(led, c).map(d => d.binding)).toStrictEqual(['bound', 'bound']);
  });

  it('fixture 2: the real owner answer binds, the stale comment is stale-release, the archived one is archived', () => {
    const [page1, page2] = recorded2.calls;
    const items = [...page1.response.result.structuredContent.items, ...page2.response.result.structuredContent.items];
    const led = fixtureLedger(recorded2.witness.publishedReleaseId, recorded2.witness.previousReleaseId);

    const answer = items.find(i => i.commentId === '00000011-1111-4111-8111-111111111111')!;
    expect(answer.body).toBe('Réponse : D1 A · D2 B');
    expect(answer.threadReleaseId).toBe(recorded2.witness.publishedReleaseId);
    expect(bindDecisions(led, answer as PagesComment).map(d => [d.code, d.optionCode, d.binding]))
      .toStrictEqual([['D1', 'A', 'bound'], ['D2', 'B', 'bound']]);

    const stale = items.find(i => i.commentId === '00000031-1111-4111-8111-111111111111')!;
    expect(stale.threadReleaseId).toBe(recorded2.witness.previousReleaseId);
    expect(bindDecisions(led, { ...stale, body: 'D1 A' } as PagesComment).map(d => d.binding)).toStrictEqual(['stale-release']);

    const archived = items.find(i => i.commentId === '00000041-1111-4111-8111-111111111111')!;
    expect(archived.archived).toBe(true);
    expect(bindDecisions(led, { ...archived, body: 'D1 B' } as PagesComment).map(d => d.binding)).toStrictEqual(['archived']);

    // The guest comment (isOwner false) is counted, never bound: allowedResponders is "owner".
    expect(items.find(i => i.commentId === '00000021-1111-4111-8111-111111111111')!.isOwner).toBe(false);
  });

  it('fixture 2: an edit of the delivered answer supersedes it with notice edited', () => {
    const [, page2] = recorded2.calls;
    const answer = page2.response.result.structuredContent.items
      .find(i => i.commentId === '00000011-1111-4111-8111-111111111111')!;
    const led = fixtureLedger(recorded2.witness.publishedReleaseId, recorded2.witness.previousReleaseId);
    const original: PagesComment = { ...answer, editedAt: null } as PagesComment;
    const edited: PagesComment = { ...answer, editedAt: answer.editedAt } as PagesComment;
    expect(edited.editedAt).not.toBeNull();
    const result = reduceDecisionAnswer(
      { comment: edited, decisions: bindDecisions(led, edited) },
      [{ dedupeKey: decisionAnswerDedupeKey(original), comment: original, decisions: bindDecisions(led, original), state: 'deposited' }],
    );
    expect(result.supersedes).toStrictEqual({ commentId: original.commentId, editedAt: null });
    expect(result.notice).toBe('edited');
  });
});
