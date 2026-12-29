import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiFetchResponse } from '../web/src/lib/api';
import { fetchOAuthLoginPolicy, resolveSafeReturnUrl, resumeOAuthContinuation } from '../web/src/lib/oauth-transport';

vi.mock('../web/src/lib/api', () => ({ apiFetchResponse: vi.fn() }));

const request = vi.mocked(apiFetchResponse);
const policy = () => Response.json({ magicLinkSignIn: true });
const invalidRequest = (description: string) => Response.json({
  error: 'invalid_request',
  error_description: description,
}, { status: 400 });
const expired = () => invalidRequest('OAuth continuation is invalid or expired.');

afterEach(() => {
  request.mockReset();
  vi.unstubAllGlobals();
});

describe('IdP login policy', () => {
  it('keeps the per-client sign-in policy for active requests', async () => {
    request.mockResolvedValueOnce(policy());
    await expect(fetchOAuthLoginPolicy('fixture')).resolves.toEqual({ magicLinkSignIn: true, notice: null });
  });

  it('does not report an outage as an expired request', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(fetchOAuthLoginPolicy('fixture')).resolves.toEqual({ magicLinkSignIn: false, notice: 'unavailable' });
  });

  it('does not report an unknown client as an expired request', async () => {
    request.mockResolvedValueOnce(invalidRequest('Unknown OAuth client.'));
    await expect(resumeOAuthContinuation('fixture')).resolves.toBe('unavailable');
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('IdP OAuth resume', () => {
  it('stops before authorizing when the fresh policy check reports expiry', async () => {
    request.mockResolvedValueOnce(expired());
    await expect(resumeOAuthContinuation('fixture')).resolves.toBe('expired');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reports expiry when the request passes policy but expires before authorize', async () => {
    request.mockResolvedValueOnce(policy()).mockResolvedValueOnce(expired());
    await expect(resumeOAuthContinuation('fixture')).resolves.toBe('expired');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps other authorization refusals separate from expiry', async () => {
    request.mockResolvedValueOnce(policy()).mockResolvedValueOnce(invalidRequest('Unknown OAuth client.'));
    await expect(resumeOAuthContinuation('fixture')).resolves.toBe('unavailable');
  });

  it.each(['access_denied', 'invalid_scope'])(
    'delivers %s and the original state to the application', async (error) => {
      const assign = vi.fn();
      vi.stubGlobal('window', { location: { origin: 'https://idp.example.com', assign } });
      const location = `https://example.com/callback?error=${error}&iss=https%3A%2F%2Fidp.example.com&state=original%2Bstate`;
      request.mockResolvedValueOnce(policy()).mockResolvedValueOnce(new Response(null, {
        headers: { Location: location },
      }));
      await expect(resumeOAuthContinuation('fixture')).resolves.toBeNull();
      expect(assign).toHaveBeenCalledExactlyOnceWith(location);
    },
  );

  it.each([
    ['/auth/oauth/consent?state=fixture', 'https://idp.example.com/auth/oauth/consent?state=fixture'],
    ['/auth/login?continue=fixture', 'https://idp.example.com/auth/login?continue=fixture'],
    ['https://example.com/callback', 'https://example.com/callback'],
    ['http://127.0.0.1:5399/callback', 'http://127.0.0.1:5399/callback'],
  ])('resumes to the validated authorize destination %s', async (location, absolute) => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { origin: 'https://idp.example.com', assign } });
    request.mockResolvedValueOnce(policy()).mockResolvedValueOnce(new Response(null, { headers: { Location: location } }));
    await expect(resumeOAuthContinuation('fixture')).resolves.toBeNull();
    expect(assign).toHaveBeenCalledExactlyOnceWith(absolute);
  });

  it.each(['javascript:void(0)', 'http://example.com/callback', 'https://user@example.com/callback'])(
    'refuses an unsafe destination %s', async (location) => {
      const assign = vi.fn();
      vi.stubGlobal('window', { location: { origin: 'https://idp.example.com', assign } });
      request.mockResolvedValueOnce(policy()).mockResolvedValueOnce(new Response(null, { headers: { Location: location } }));
      await expect(resumeOAuthContinuation('fixture')).resolves.toBe('unavailable');
      expect(assign).not.toHaveBeenCalled();
    },
  );
});

describe('plain IdP return URL', () => {
  it.each(['//example.com', '/\t/example.com', '/\\example.com', 'https://example.com'])(
    'rejects the cross-origin URL %s', (url) => {
      expect(resolveSafeReturnUrl(url)).toBe('/auth/signed-in');
    },
  );

  it('keeps an IdP-local path', () => {
    expect(resolveSafeReturnUrl('/auth/oauth/consent?state=fixture')).toBe('/auth/oauth/consent?state=fixture');
  });
});
