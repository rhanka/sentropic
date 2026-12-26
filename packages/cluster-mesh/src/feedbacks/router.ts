import { Hono, type Context } from 'hono';
import {
  FeedbackError,
  isFeedbackSegment,
  isFeedbackTargetId,
  normalizeFeedbackText,
  requireFeedbackDecision,
  requireFeedbackReasonCode,
  requireFeedbackRevision,
  requireFeedbackStars,
  requireFeedbackTarget,
  requireFeedbackTextState,
  requireFeedbackVersion,
  type FeedbackPage,
  type FeedbackTarget,
  type FeedbackVerdict,
} from './contract.js';
import { decodeRatingCursor, decodeFeedbackReference, encodeFeedbackCursor, requireFeedbackLimit } from './paging.js';
import {
  assertAllowedKeys,
  assertSameOrigin,
  assertEmptyBody,
  FEEDBACKS_GENERIC_MESSAGE as GENERIC_MESSAGE,
  ownRatingDto as ownDto,
  readJsonBody,
  requireFeedbackDate,
} from './router-guards.js';
import type { FeedbackBulkEntry, FeedbacksAuthority, FeedbackListingPage, FeedbacksStorage, FeedbacksWriteLimiter } from './storage.js';
import { createFeedbacksWriteLimiter } from './limiter.js';

export interface FeedbacksRouterOptions {
  readonly storage: FeedbacksStorage;
  readonly authority: FeedbacksAuthority;
  readonly app: string;
  readonly publicOrigin: string;
  /** Defaults to closed. */
  readonly publicTexts?: boolean;
  /** Defaults to five ratings. */
  readonly minimumAggregateCount?: number;
  /** Host-known UTC day after which no backup contains a withdrawal. */
  readonly backupsUntil?: () => string | null | Promise<string | null>;
  /** Optional host limiter; defaults to the in-memory 30 writes per minute and per account. */
  readonly limiter?: FeedbacksWriteLimiter;
  /** Caller-chosen bound for one bulk decision request; required, there is no hidden default. */
  readonly moderationBatchLimit: number;
  readonly now?: () => Date;
}

const emptyPage = { items: [], nextCursor: null };

export const createFeedbacksRouter = (options: FeedbacksRouterOptions): Hono => {
  const { storage, authority, app, publicOrigin } = options;
  if (!isFeedbackSegment(app)) throw new Error('feedbacks: invalid mount app');
  const origin = new URL(publicOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || publicOrigin !== origin.origin) {
    throw new Error('feedbacks: publicOrigin must be an HTTP or HTTPS origin');
  }
  const minimumCount = options.minimumAggregateCount ?? 5;
  if (!Number.isSafeInteger(minimumCount) || minimumCount < 1) {
    throw new Error('feedbacks: minimumAggregateCount must be a positive integer');
  }
  const limiter = options.limiter ?? createFeedbacksWriteLimiter();
  if (!Number.isInteger(options.moderationBatchLimit) || options.moderationBatchLimit < 1) {
    throw new Error('feedbacks: moderationBatchLimit must be a positive integer');
  }
  const batchLimit = options.moderationBatchLimit;
  const now = options.now ?? (() => new Date());
  const router = new Hono();
  router.use('*', async (context, next) => {
    context.header('Cache-Control', 'no-store');
    await next();
  });

  router.onError((error, context) => {
    if (error instanceof FeedbackError) {
      return context.json({ code: error.code, message: GENERIC_MESSAGE }, error.status as 400);
    }
    return context.json({ code: 'internal', message: GENERIC_MESSAGE }, 500);
  });

  const identify = async (context: { req: { method: string; path: string; header: (name: string) => string | undefined } }): Promise<string | null> => {
    try {
      const accountId = await authority.identify({
        method: context.req.method,
        path: context.req.path,
        headers: {
          authorization: context.req.header('authorization') ?? null,
          cookie: context.req.header('cookie') ?? null,
        },
      });
      return accountId !== null && accountId.length > 0 ? accountId : null;
    } catch {
      return null;
    }
  };

  const guardWrite = async (context: Context): Promise<Record<string, unknown>> => {
    assertSameOrigin(context.req, publicOrigin);
    if (new URL(context.req.url).searchParams.size) throw new FeedbackError('invalid_target', 400);
    return readJsonBody(context.req);
  };

  const guardApp = (requested: unknown): void => {
    if (!isFeedbackSegment(requested)) throw new FeedbackError('invalid_target', 400);
    if (requested !== app) throw new FeedbackError('denied', 403);
  };

  const scopedTarget = (input: Record<string, unknown>): FeedbackTarget => {
    guardApp(input.app);
    return requireFeedbackTarget(input);
  };

  const queryWithApp = (context: Context, keys: readonly string[]): Record<string, string | undefined> => {
    const params = new URL(context.req.url).searchParams;
    const query = Object.fromEntries(params);
    assertAllowedKeys(query, ['app', ...keys]);
    if (params.size !== Object.keys(query).length) throw new FeedbackError('invalid_target', 400);
    guardApp(query.app);
    return query;
  };

  const targetFromQuery = (context: Context, keys: readonly string[] = []): FeedbackTarget =>
    requireFeedbackTarget(queryWithApp(context, ['kind', 'id', ...keys]));

  const requireAccount = async (context: Parameters<typeof identify>[0]): Promise<string> => {
    const accountId = await identify(context);
    if (accountId === null) throw new FeedbackError('unauthenticated', 401);
    return accountId;
  };

  const allow = async (check: () => Promise<boolean>): Promise<boolean> => {
    try {
      return (await check()) === true;
    } catch {
      return false;
    }
  };

  const catalogCheck = () => {
    const checks = new Map<string, Promise<boolean>>();
    return (target: FeedbackTarget): Promise<boolean> => {
      const key = JSON.stringify([target.app, target.kind, target.id]);
      let known = checks.get(key);
      if (!known) {
        known = authority.targetExists(target);
        checks.set(key, known);
      }
      return known;
    };
  };

  const requireKnownTarget = async (target: FeedbackTarget, exists = authority.targetExists.bind(authority)): Promise<void> => {
    if (!await exists(target)) throw new FeedbackError('denied', 403);
  };

  const knownItems = async <T extends { target: FeedbackTarget }>(items: readonly T[], exists = catalogCheck()): Promise<T[]> => {
    const known = await Promise.all(items.map((item) => exists(item.target)));
    return items.filter((_, index) => known[index]);
  };

  const knownPage = async <T extends { target: FeedbackTarget; reference: string }>(
    query: Record<string, string | undefined>,
    list: (page: FeedbackListingPage) => Promise<FeedbackPage<T>>,
    date: (item: T) => string,
  ): Promise<FeedbackPage<T>> => {
    const limit = requireFeedbackLimit(query.limit);
    let cursor = query.cursor ?? null;
    const items: T[] = [];
    const exists = catalogCheck();
    const seen = new Set<string>();
    let continuation = false;
    do {
      const page = await list({ limit, cursor, continuation });
      for (const item of await knownItems(page.items, exists)) {
        if (seen.has(item.reference)) continue;
        seen.add(item.reference);
        items.push(item);
      }
      cursor = page.nextCursor;
      continuation = true;
    } while (items.length <= limit && cursor !== null);
    const anchor = items[limit - 1];
    return {
      items: items.slice(0, limit),
      nextCursor: items.length > limit && anchor ? encodeFeedbackCursor(date(anchor), anchor.reference) : null,
    };
  };

  const requireModerator = async (accountId: string): Promise<void> => {
    if (!(await allow(() => authority.isModerator(accountId, app)))) throw new FeedbackError('forbidden', 403);
  };

  router.get('/aggregate', async (context) => {
    const target = targetFromQuery(context);
    if (!await authority.targetExists(target)) return context.json({ items: [] });
    const aggregate = await storage.aggregate(target);
    return context.json({
      target: aggregate.target,
      count: aggregate.count,
      average: aggregate.count >= minimumCount ? aggregate.average : null,
    });
  });

  router.get('/aggregates', async (context) => {
    queryWithApp(context, []);
    return context.json({ items: await knownItems(await storage.listAggregates(app, minimumCount)) });
  });

  router.get('/texts', async (context) => {
    const target = targetFromQuery(context, ['limit', 'cursor']);
    const limit = requireFeedbackLimit(context.req.query('limit'));
    decodeRatingCursor(context.req.query('cursor'));
    if (options.publicTexts !== true || !await authority.targetExists(target)) return context.json(emptyPage);
    const page = await storage.listApproved(target, { limit, cursor: context.req.query('cursor') ?? null });
    return context.json(page);
  });

  router.get('/mine', async (context) => {
    const accountId = await requireAccount(context);
    const target = targetFromQuery(context);
    if (!await authority.targetExists(target)) return context.json({ items: [] });
    const own = await storage.getOwn(target, accountId);
    if (!own) throw new FeedbackError('not_found', 404);
    return context.json(ownDto(own));
  });

  router.get('/mine/all', async (context) => {
    const accountId = await requireAccount(context);
    queryWithApp(context, []);
    const items = await knownItems(await storage.listOwn(app, accountId));
    return context.json({ items: items.map(ownDto) });
  });

  router.put('/rating', async (context) => {
    const accountId = await requireAccount(context);
    if (!(await limiter.consume(accountId))) throw new FeedbackError('rate_limited', 429);
    const body = await guardWrite(context);
    assertAllowedKeys(body, ['app', 'kind', 'id', 'stars', 'text', 'version']);
    const target = scopedTarget(body);
    await requireKnownTarget(target);
    const stars = requireFeedbackStars(body.stars);
    const text = normalizeFeedbackText(body.text);
    const version = body.version === undefined ? undefined : requireFeedbackVersion(body.version);
    const eligibility = await Promise.resolve().then(() => authority.canRate(accountId, target)).catch(() => false);
    if (eligibility !== true) throw new FeedbackError(eligibility === 'adult_required' ? eligibility : 'denied', 403);
    if (typeof text === 'string' && !(await allow(() => authority.canWriteText(accountId, target.app)))) {
      throw new FeedbackError('text_not_allowed', 403);
    }
    const row = await storage.put(
      { target, accountId, stars, text, version },
      now().toISOString(),
    );
    return context.json(ownDto(row));
  });

  router.delete('/rating', async (context) => {
    const accountId = await requireAccount(context);
    if (!(await limiter.consume(accountId))) throw new FeedbackError('rate_limited', 429);
    assertSameOrigin(context.req, publicOrigin);
    const target = targetFromQuery(context);
    await requireKnownTarget(target);
    await assertEmptyBody(context.req.raw);
    const backupsUntil = await options.backupsUntil?.() ?? null;
    const withdrawn = await storage.withdraw(target, accountId);
    if (!withdrawn) throw new FeedbackError('not_found', 404);
    return context.json({ withdrawn: true, backupsUntil });
  });

  router.get('/moderation', async (context) => {
    const accountId = await requireAccount(context);
    const target = targetFromQuery(context, ['state', 'limit', 'cursor']);
    await requireModerator(accountId);
    const state = requireFeedbackTextState(context.req.query('state') ?? 'received');
    const limit = requireFeedbackLimit(context.req.query('limit'));
    decodeRatingCursor(context.req.query('cursor'));
    if (!await authority.targetExists(target)) return context.json(emptyPage);
    const page = await storage.listForModeration(target, state, {
      limit,
      cursor: context.req.query('cursor') ?? null,
    });
    return context.json(page);
  });

  router.get('/moderation/ratings', async (context) => {
    const accountId = await requireAccount(context);
    const query = queryWithApp(context, ['kind', 'id', 'version', 'since', 'until', 'limit', 'cursor']);
    await requireModerator(accountId);
    const { id, kind } = query;
    if ((id !== undefined && !isFeedbackTargetId(id)) || (kind !== undefined && !isFeedbackSegment(kind))) throw new FeedbackError('invalid_target', 400);
    const version = query.version === undefined ? undefined : requireFeedbackVersion(query.version);
    const since = requireFeedbackDate(query.since);
    const until = requireFeedbackDate(query.until);
    const page = await knownPage(query, (page) => storage.listRatings({ app, id, kind, version, since, until }, page), (item) => item.updatedAt);
    return context.json({ ...page, items: page.items.map(ownDto) });
  });

  router.get('/moderation/waiting', async (context) => {
    const accountId = await requireAccount(context);
    const query = queryWithApp(context, ['limit', 'cursor']);
    await requireModerator(accountId);
    return context.json(await knownPage(query, (page) => storage.listWaiting(app, page), (item) => item.changedAt));
  });

  router.post('/moderation/decision', async (context) => {
    const accountId = await requireAccount(context);
    const body = await guardWrite(context);
    assertAllowedKeys(body, ['reference', 'revision', 'decision', 'reasonCode', 'expectedState']);
    const reference = decodeFeedbackReference(body.reference);
    if (!reference) throw new FeedbackError('invalid_decision', 400);
    const revision = requireFeedbackRevision(body.revision);
    const decision: FeedbackVerdict = requireFeedbackDecision(body.decision);
    const reasonCode = requireFeedbackReasonCode(body.reasonCode);
    const expectedState = body.expectedState === undefined ? undefined : requireFeedbackTextState(body.expectedState);
    await requireModerator(accountId);
    const target = await storage.targetOfReference(reference);
    if (!target) throw new FeedbackError('not_found', 404);
    guardApp(target.app);
    await requireKnownTarget(target);
    const row = await storage.decideByReference(reference, decision, now().toISOString(), {
      expectedRevision: revision,
      ...(expectedState !== undefined ? { expectedState } : {}),
      actor: { kind: 'human', ref: accountId, isModerator: true },
      ...(reasonCode !== undefined ? { reasonCode } : {}),
    });
    if (!row) throw new FeedbackError('not_found', 404);
    return context.json(ownDto(row));
  });

  router.post('/moderation/decisions', async (context) => {
    const accountId = await requireAccount(context);
    const body = await guardWrite(context);
    assertAllowedKeys(body, ['entries']);
    if (!Array.isArray(body.entries)) throw new FeedbackError('invalid_decision', 400);
    if (body.entries.length > batchLimit) throw new FeedbackError('batch_too_large', 400);
    await requireModerator(accountId);
    const entries: FeedbackBulkEntry[] = [];
    const exists = catalogCheck();
    for (const raw of body.entries) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new FeedbackError('invalid_decision', 400);
      const entry = raw as Record<string, unknown>;
      assertAllowedKeys(entry, ['reference', 'revision', 'decision', 'reasonCode']);
      if (typeof entry.reference !== 'string') throw new FeedbackError('invalid_decision', 400);
      const reference = decodeFeedbackReference(entry.reference);
      if (reference) {
        const resolved = await storage.targetOfReference(reference);
        if (resolved) {
          guardApp(resolved.app);
          await requireKnownTarget(resolved, exists);
        }
      }
      entries.push(Object.freeze({
        reference: entry.reference,
        revision: entry.revision as number,
        verdict: entry.decision as FeedbackVerdict,
        ...(entry.reasonCode === undefined ? {} : { reasonCode: requireFeedbackReasonCode(entry.reasonCode) }),
      }));
    }
    const results = await storage.decideBulk(entries, {
      app,
      actor: { kind: 'human', ref: accountId, isModerator: true },
      now: now().toISOString(),
      maxEntries: batchLimit,
    });
    return context.json({ results });
  });

  router.all('*', (context) => context.json({ code: 'not_found', message: GENERIC_MESSAGE }, 404));
  return router;
};
