import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { oauthWebResume } from '../oauth-web-resume';

const path = '/authorize';
const callback = 'https://example.com/callback';
const web = { headers: { 'X-IdP-Web-Resume': '1' } };

const createApp = () => {
  const app = new Hono();
  app.use(path, oauthWebResume);
  app.get(path, (c) => {
    if (c.req.query('continue') === 'expired') return c.json({ error: 'invalid_request' }, 400);
    c.header('Cache-Control', 'private');
    c.header('Set-Cookie', 'fixture=1; HttpOnly');
    return c.redirect(callback, 302);
  });
  return app;
};

describe('IdP web continuation', () => {
  it('makes the validated destination available to the web screen without following it', async () => {
    const response = await createApp().request(`${path}?continue=active`, web);
    expect(response.status).toBe(200);
    expect(response.headers.get('Location')).toBe(callback);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Set-Cookie')).toBe('fixture=1; HttpOnly');
  });

  it('preserves native redirects for standard OAuth requests and requests without a continuation', async () => {
    const app = createApp();
    const responses = await Promise.all([app.request(`${path}?continue=active`), app.request(path, web)]);
    for (const response of responses) {
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(callback);
    }
  });

  it('preserves the authoritative expiry and supplies no destination', async () => {
    const response = await createApp().request(`${path}?continue=expired`, web);
    expect(response.status).toBe(400);
    expect(response.headers.has('Location')).toBe(false);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_request' });
  });
});
