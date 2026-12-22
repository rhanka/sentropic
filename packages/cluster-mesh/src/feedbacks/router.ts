import { Hono } from 'hono';
import {
  FeedbackError,
  normalizeFeedbackText,
  requireFeedbackDecision,
  requireFeedbackStars,
  requireFeedbackTarget,
  requireFeedbackTextState,
  type FeedbackTarget,
} from './contract.js';
import { requireFeedbackLimit } from './paging.js';
import {
  assertAllowedKeys,
  assertSameOrigin,
  FEEDBACKS_GENERIC_MESSAGE as GENERIC_MESSAGE,
  ownRatingDto as ownDto,
  readJsonBody,
} from './router-guards.js';
import type { FeedbacksAuthority, FeedbacksStorage, FeedbacksWriteLimiter } from './storage.js';
import { createFeedbacksWriteLimiter } from './limiter.js';

export interface FeedbacksRouterOptions {
  readonly storage: FeedbacksStorage;
  readonly authority: FeedbacksAuthority;
  /** Optional host limiter; defaults to the in-memory 30 writes per minute and per account. */
  readonly limiter?: FeedbacksWriteLimiter;
  readonly now?: () => Date;
}

export const createFeedbacksRouter = (options: FeedbacksRouterOptions): Hono => {
  const { storage, authority } = options;
  const limiter = options.limiter ?? createFeedbacksWriteLimiter();
  const now = options.now ?? (() => new Date());
  const router = new Hono();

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

  const guardWrite = async (context: {
    req: {
      header: (name: string) => string | undefined;
      text: () => Promise<string>;
    };
  }): Promise<Record<string, unknown>> => readJsonBody(context.req);

  const targetFromQuery = (context: { req: { query: () => Record<string, string> } }): FeedbackTarget => {
    const query = context.req.query();
    assertAllowedKeys(query, ['app', 'kind', 'id', 'limit', 'cursor', 'state']);
    return requireFeedbackTarget({ app: query.app, kind: query.kind, id: query.id });
  };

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

  router.get('/aggregate', async (context) => {
    const target = targetFromQuery(context);
    const aggregate = await storage.aggregate(target);
    return context.json({
      target: aggregate.target,
      count: aggregate.count,
      average: aggregate.average,
    });
  });

  router.get('/texts', async (context) => {
    const target = targetFromQuery(context);
    const limit = requireFeedbackLimit(context.req.query('limit'));
    const page = await storage.listApproved(target, { limit, cursor: context.req.query('cursor') ?? null });
    return context.json(page);
  });

  router.get('/mine', async (context) => {
    const accountId = await requireAccount(context);
    const target = targetFromQuery(context);
    const own = await storage.getOwn(target, accountId);
    if (!own) throw new FeedbackError('not_found', 404);
    return context.json(ownDto(own));
  });

  router.put('/rating', async (context) => {
    const accountId = await requireAccount(context);
    const body = await guardWrite(context);
    if (!(await limiter.consume(accountId))) throw new FeedbackError('rate_limited', 429);
    assertAllowedKeys(body, ['app', 'kind', 'id', 'stars', 'text']);
    const target = requireFeedbackTarget(body);
    const stars = requireFeedbackStars(body.stars);
    const text = normalizeFeedbackText(body.text);
    if (!(await allow(() => authority.canRate(accountId, target)))) {
      throw new FeedbackError('denied', 403);
    }
    if (text !== undefined && !(await allow(() => authority.canWriteText(accountId, target.app)))) {
      throw new FeedbackError('text_not_allowed', 403);
    }
    const row = await storage.put(
      text === undefined ? { target, accountId, stars } : { target, accountId, stars, text },
      now().toISOString(),
    );
    return context.json(ownDto(row));
  });

  router.delete('/rating', async (context) => {
    const accountId = await requireAccount(context);
    assertSameOrigin(context.req);
    if (!(await limiter.consume(accountId))) throw new FeedbackError('rate_limited', 429);
    const query = context.req.query();
    assertAllowedKeys(query, ['app', 'kind', 'id']);
    const target = requireFeedbackTarget({ app: query.app, kind: query.kind, id: query.id });
    const withdrawn = await storage.withdraw(target, accountId);
    if (!withdrawn) throw new FeedbackError('not_found', 404);
    return context.json({ withdrawn: true });
  });

  router.get('/moderation', async (context) => {
    const accountId = await requireAccount(context);
    const target = targetFromQuery(context);
    if (!(await allow(() => authority.isModerator(accountId, target.app)))) {
      throw new FeedbackError('forbidden', 403);
    }
    const state = requireFeedbackTextState(context.req.query('state') ?? 'received');
    const limit = requireFeedbackLimit(context.req.query('limit'));
    const page = await storage.listForModeration(target, state, {
      limit,
      cursor: context.req.query('cursor') ?? null,
    });
    return context.json(page);
  });

  router.post('/moderation/decision', async (context) => {
    const accountId = await requireAccount(context);
    const body = await guardWrite(context);
    assertAllowedKeys(body, ['app', 'kind', 'id', 'accountId', 'decision']);
    const target = requireFeedbackTarget(body);
    if (typeof body.accountId !== 'string' || body.accountId.length === 0 || body.accountId.length > 256 || /\s/.test(body.accountId)) {
      throw new FeedbackError('invalid_target', 400);
    }
    const decision = requireFeedbackDecision(body.decision);
    if (!(await allow(() => authority.isModerator(accountId, target.app)))) {
      throw new FeedbackError('forbidden', 403);
    }
    const row = await storage.decide(target, body.accountId, decision, now().toISOString());
    if (!row) throw new FeedbackError('not_found', 404);
    return context.json(ownDto(row));
  });

  return router;
};
