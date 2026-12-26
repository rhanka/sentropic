import { AsyncLocalStorage } from 'node:async_hooks';
import { Hono } from 'hono';
import type { SiteLoginSession } from '../../../../packages/auth-hono/src/site-login/types.ts';
import { createFeedbacksRouter } from '../../../../packages/cluster-mesh/src/feedbacks/router.ts';
import { createFeedbacksWriteLimiter } from '../../../../packages/cluster-mesh/src/feedbacks/limiter.ts';
import { gamesError as error, mountAccountRoutes } from './account-routes.ts';
import { FeedbackError } from '../../../../packages/cluster-mesh/src/feedbacks/contract.ts';
import { gamesApp, type Account, type GamesData, type GamesLogin } from './ports.ts';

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
}) {
  const { data, login, publicOrigin } = options;
  const now = options.now ?? (() => new Date());
  const app = new Hono();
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

  app.onError((cause, context) => cause instanceof FeedbackError
    ? context.json({ code: cause.code, message: 'Games operation could not be completed' }, cause.status as 400)
    : error(context, 'internal', 500));
  app.use('*', async (context, next) => {
    context.header('Cache-Control', 'no-store');
    await next();
  });
  app.get('/healthz', (context) => context.body(null, 200));
  // One Games process owns the writes. Keep mark/replay and reads ordered, and cap queued requests.
  let tail = Promise.resolve();
  let queued = 0;
  app.use('*', async (context, next) => {
    if (queued >= 32) {
      context.res = error(context, 'internal', 503);
      return;
    }
    queued++;
    const before = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => { release = resolve; });
    try {
      await before;
      if (context.req.raw.signal.aborted) {
        context.res = error(context, 'internal', 503);
        return;
      }
      await data.ready();
      await next();
    } catch {
      context.res = error(context, 'internal', context.req.path === '/readyz' ? 503 : 500);
    } finally {
      queued--;
      release();
    }
  });
  app.get('/readyz', (context) => context.body(null, 200));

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
      await next();
      return;
    }
    if (!privateCalls.has(call)) {
      context.res = error(context, 'not_found', 404);
      return;
    }
    const session = await login.readSession(context.req.raw);
    const account = session ? await data.find(session.userId) : null;
    await actor.run({ session, account }, next);
  });
  app.route(opinions, feedbacks);

  mountAccountRoutes(app, api, data, login, now);

  app.notFound((c) => error(c, 'not_found', 404));
  return app;
}
