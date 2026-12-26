import { AsyncLocalStorage } from 'node:async_hooks';
import { Hono, type ErrorHandler } from 'hono';
import type { SiteLoginSession } from '../../../../packages/auth-hono/src/site-login/types.ts';
import { createFeedbacksRouter } from '../../../../packages/cluster-mesh/src/feedbacks/router.ts';
import { createFeedbacksWriteLimiter } from '../../../../packages/cluster-mesh/src/feedbacks/limiter.ts';
import { FEEDBACKS_GENERIC_MESSAGE } from '../../../../packages/cluster-mesh/src/feedbacks/router-guards.ts';
import { gamesError as error, mountAccountRoutes } from './account-routes.ts';
import { FeedbackError } from '../../../../packages/cluster-mesh/src/feedbacks/contract.ts';
import { GamesUnavailable, gamesApp, type Account, type GamesData, type GamesLogin } from './ports.ts';

const api = '/api/games/v1';
const opinions = `${api}/feedbacks`;
const publicReads = new Set([`GET ${opinions}/aggregates`, `GET ${opinions}/texts`]);
const privateCalls = new Set([
  `PUT ${opinions}/rating`, `DELETE ${opinions}/rating`, `GET ${opinions}/mine/all`,
  `GET ${opinions}/moderation/ratings`,
]);
export function createGamesApp(options: {
  publicOrigin: string;
  login: GamesLogin;
  data: GamesData;
  moderators?: ReadonlySet<string>;
  now?: () => Date;
  log?: (message: string) => void;
}) {
  const { data, login, publicOrigin } = options;
  const now = options.now ?? (() => new Date());
  const app = new Hono();
  const log = options.log ?? (() => {});
  const actor = new AsyncLocalStorage<{ session: SiteLoginSession | null; account: Account | null }>();
  const limiter = createFeedbacksWriteLimiter();
  const feedbacks = createFeedbacksRouter({
    app: gamesApp, publicOrigin, storage: data.opinions, now,
    ignoreUnknownRatingFields: true,
    publicTexts: false, moderationBatchLimit: 50,
    limiter: { consume: (accountId) => limiter.consume(actor.getStore()?.session?.userId ?? accountId) },
    authority: {
      // The namespace also needs a distinct signed-in identity before age declaration.
      identify: async () => {
        const current = actor.getStore();
        return current?.account?.id ?? (current?.session ? `undeclared:${current.session.userId}` : null);
      },
      targetExists: async (target) => target.app === gamesApp && target.kind === 'game' && data.hasGame(target.id),
      canRate: async () => actor.getStore()?.account ? true : 'adult_required',
      canWriteText: async () => Boolean(actor.getStore()?.account),
      isModerator: async () => {
        const session = actor.getStore()?.session;
        return Boolean(session && options.moderators?.has(session.userId));
      },
    },
  });

  const handleError: ErrorHandler = (cause, context) => {
    if (cause instanceof FeedbackError) return error(context, cause.code, cause.status as 400);
    if (cause instanceof GamesUnavailable) return error(context, 'unavailable', 503);
    if (context.req.path === '/readyz') {
      log('Games readiness check failed');
      return error(context, 'unavailable', 503);
    }
    return error(context, 'internal', 500);
  };
  app.onError(handleError);
  feedbacks.onError((cause, context) => cause instanceof FeedbackError
    ? context.json({ code: cause.code, message: FEEDBACKS_GENERIC_MESSAGE }, cause.status as 400)
    : handleError(cause, context));
  app.use('*', async (context, next) => {
    context.header('Cache-Control', 'no-store');
    await next();
    // Route templates are registered by Games. Never log the URL or error object.
    if (context.res.status === 500 || context.res.status === 502) {
      log(`Games request failed at ${context.req.routePath}`);
    }
  });
  app.get('/healthz', (context) => context.body(null, 200));
  app.get('/readyz', async (context) => {
    await data.ready(false);
    return context.body(null, 200);
  });

  // Gate anonymous traffic without trusting forwarded addresses. Account routes
  // also apply their own per-account budgets once the session is verified.
  const budgets = new Map(Object.entries({
    'GET /auth/login': 120, 'GET /auth/callback': 120, 'POST /auth/logout': 120,
    [`POST ${api}/me/age`]: 300,
    [`GET ${api}/me/export`]: 120,
    [`POST ${api}/me/erase`]: 120,
    [`POST ${api}/session/end`]: 300,
    [`GET ${opinions}/aggregates`]: 300,
  }).map(([route, limit]) => [route, createFeedbacksWriteLimiter({ limit, now: () => now().getTime() })]));
  app.use('*', async (context, next) => {
    const method = context.req.method === 'HEAD' ? 'GET' : context.req.method;
    const budget = budgets.get(`${method} ${context.req.path}`);
    if (budget && !await budget.consume('all')) return error(context, 'rate_limited', 429);
    return next();
  });

  app.get('/auth/login', (c) => login.route(c.req.raw));
  app.get('/auth/callback', (c) => login.route(c.req.raw));
  app.get('/auth/logout', (c) => login.route(c.req.raw));
  app.post('/auth/logout', (c) => login.route(c.req.raw));

  app.use(`${api}/*`, async (context, next) => {
    const request = context.req.raw;
    if (request.method === 'POST' && request.headers.get('origin') !== publicOrigin) {
      context.res = error(context, 'origin_mismatch', 403);
      return;
    }
    await next();
  });

  app.use(`${opinions}/*`, async (context, next) => {
    const call = `${context.req.method} ${context.req.path}`;
    if (publicReads.has(call)) {
      if (call === `GET ${opinions}/aggregates`) await data.ready(false);
      await next();
      return;
    }
    if (!privateCalls.has(call)) {
      context.res = error(context, 'not_found', 404);
      return;
    }
    const session = await login.readSession(context.req.raw);
    if (session) await data.ready(false);
    const account = session ? await data.find(session.userId) : null;
    await actor.run({ session, account }, next);
  });
  app.route(opinions, feedbacks);

  mountAccountRoutes(app, api, data, login, now);

  app.notFound((c) => error(c, 'not_found', 404));
  return app;
}
