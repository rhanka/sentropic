import type { Hono, Context } from 'hono';
import { ownRatingDto, readJsonBody } from '../../../../packages/cluster-mesh/src/feedbacks/router-guards.ts';
import { gamesApp, type Account, type GamesData, type GamesLogin } from './ports.ts';

const ageDto = (account: Account | null) =>
  account ? { kind: 'adult', age: account.age } : { kind: null, age: 'none' };

export function gamesError(context: Context, code: string, status: 400 | 401 | 403 | 404 | 413 | 500 | 503) {
  return context.json({ code, message: 'Games operation could not be completed' }, status);
}

export function mountAccountRoutes(app: Hono, api: string, data: GamesData, login: GamesLogin, now: () => Date) {
  async function end(request: Request): Promise<Response> {
    const url = new URL('/auth/logout', request.url);
    return login.route(new Request(url, { method: 'POST', headers: request.headers }));
  }

  app.get(`${api}/me`, async (c) => {
    const session = await login.readSession(c.req.raw);
    return session ? c.json(ageDto(await data.find(session.userId))) : gamesError(c, 'unauthenticated', 401);
  });

  app.post(`${api}/me/age`, async (c) => {
    const session = await login.readSession(c.req.raw);
    if (!session) return gamesError(c, 'unauthenticated', 401);
    if ((await readJsonBody(c.req.raw)).adult !== true) return gamesError(c, 'adult_required', 403);
    return c.json(ageDto(await data.declare(session.userId)));
  });

  app.get(`${api}/me/export`, async (c) => {
    const session = await login.readSession(c.req.raw);
    if (!session) return gamesError(c, 'unauthenticated', 401);
    const account = await data.find(session.userId);
    const opinions = account ? await data.opinions.listOwn(gamesApp, account.id) : [];
    return c.json({ exportedAt: now().toISOString(), age: account?.age ?? 'none', opinions: opinions.map(ownRatingDto) });
  });

  app.post(`${api}/me/erase`, async (c) => {
    const session = await login.readSession(c.req.raw);
    if (!session) return gamesError(c, 'unauthenticated', 401);
    await readJsonBody(c.req.raw);
    const account = await data.find(session.userId);
    if (account) await data.erase(account);
    const ended = await end(c.req.raw);
    if (ended.status !== 303) return gamesError(c, 'internal', 500);
    const response = c.json({ erased: true, backupsUntil: null });
    for (const cookie of ended.headers.getSetCookie()) response.headers.append('Set-Cookie', cookie);
    return response;
  });

  app.post(`${api}/session/end`, async (c) => {
    if (!await login.readSession(c.req.raw)) return gamesError(c, 'unauthenticated', 401);
    await readJsonBody(c.req.raw);
    const ended = await end(c.req.raw);
    if (ended.status !== 303) return gamesError(c, 'internal', 500);
    const response = c.body(null, 204);
    for (const cookie of ended.headers.getSetCookie()) response.headers.append('Set-Cookie', cookie);
    return response;
  });
}
