import type {
  AuthUiFederationProvider,
  OAuthConsentDetails,
  OAuthConsentTransport,
} from '@sentropic/auth-ui';

import { ApiError, apiFetch, apiFetchResponse } from './api';

// BR-39m A0-bis — IdP-origin OAuth consent transport + authorize continuation.
//
// Line-by-line analog of the product `ui/`
// `src/lib/services/oauth-transport.ts`, except same-origin: the IdP serves the
// consent screen and its OIDC API on one origin, so consent endpoints are the
// absolute IdP paths `/api/v1/auth/oauth/consent*` and the authorize
// continuation re-enters the same-origin `/api/v1/auth/oauth/authorize`.

interface CreateIdpOAuthConsentTransportOptions {
  onUnauthorized?: () => void;
}

const IDP_OAUTH_PATH = '/api/v1/auth/oauth';

export const createIdpOAuthConsentTransport = (
  options: CreateIdpOAuthConsentTransportOptions = {},
): OAuthConsentTransport => ({
  async getConsent({ state }): Promise<OAuthConsentDetails> {
    return withUnauthorizedHandler(options, async () => {
      const params = new URLSearchParams({ state });
      const response = await apiFetch(`${IDP_OAUTH_PATH}/consent?${params.toString()}`, {
        method: 'GET',
      });
      return response.json() as Promise<OAuthConsentDetails>;
    });
  },

  async submitConsentDecision(input): Promise<{ redirectTo: string }> {
    return withUnauthorizedHandler(options, async () => {
      const response = await apiFetch(`${IDP_OAUTH_PATH}/consent/decision`, {
        body: JSON.stringify(input),
        headers: {
          Accept: 'application/json',
        },
        method: 'POST',
      });
      return response.json() as Promise<{ redirectTo: string }>;
    });
  },
});

export type OAuthResumeNotice = 'expired' | 'unavailable';

const classifyRefusal = async (response: Response): Promise<OAuthResumeNotice> => {
  if (response.status === 400) {
    const data = (await response.json()) as { error?: unknown; error_description?: unknown };
    if (data?.error === 'invalid_request' && data.error_description === 'OAuth continuation is invalid or expired.') {
      return 'expired';
    }
  }
  return 'unavailable';
};

export const fetchOAuthLoginPolicy = async (
  continuation: string,
): Promise<{ magicLinkSignIn: boolean; notice: OAuthResumeNotice | null }> => {
  try {
    const params = new URLSearchParams({ continue: continuation });
    const response = await apiFetchResponse(`${IDP_OAUTH_PATH}/login-policy?${params.toString()}`, {
      method: 'GET',
      cache: 'no-store',
    });
    if (!response.ok) return { magicLinkSignIn: false, notice: await classifyRefusal(response) };
    const data = (await response.json()) as { magicLinkSignIn?: unknown };
    return { magicLinkSignIn: data?.magicLinkSignIn === true, notice: null };
  } catch {
    return { magicLinkSignIn: false, notice: 'unavailable' };
  }
};

// Recheck the sealed request immediately before resuming authorize on the IdP.
export const resumeOAuthContinuation = async (continuation: string): Promise<OAuthResumeNotice | null> => {
  const { notice } = await fetchOAuthLoginPolicy(continuation);
  if (notice) return notice;
  try {
    const params = new URLSearchParams({ continue: continuation });
    const response = await apiFetchResponse(`${IDP_OAUTH_PATH}/authorize?${params.toString()}`, {
      headers: { 'X-IdP-Web-Resume': '1' },
      cache: 'no-store',
      redirect: 'error',
    });
    // Authorize can still see the continuation expire between the two requests.
    if (!response.ok) return await classifyRefusal(response);
    const location = response.headers.get('Location');
    if (!location) return 'unavailable';
    // Only the IdP's authorize response can provide a client redirect.
    const target = new URL(location, window.location.origin);
    if (target.username || target.password) return 'unavailable';
    const allowedHttp = target.protocol === 'http:' && (
      target.origin === window.location.origin || ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
    );
    if (target.protocol !== 'https:' && !allowedHttp) return 'unavailable';
    if (target.searchParams.has('error') && !target.searchParams.has('code')) return 'unavailable';
    if (target.origin === window.location.origin && ['/auth/login', '/auth/register'].includes(target.pathname)) {
      return 'unavailable';
    }
    window.location.assign(target.href);
    return null;
  } catch {
    return 'unavailable';
  }
};

const FORWARD_AUTH_PARAMS = ['continue', 'login_hint', 'returnUrl'] as const;

export const buildAuthForwardQuery = (search: string): string => {
  const incoming = new URLSearchParams(search);
  const forwarded = new URLSearchParams();
  for (const key of FORWARD_AUTH_PARAMS) {
    const value = incoming.get(key);
    if (value) forwarded.set(key, value);
  }
  const encoded = forwarded.toString();
  return encoded ? `?${encoded}` : '';
};

export const resolveSafeReturnUrl = (raw: string | null | undefined, fallback = '/auth/signed-in'): string => {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || /[\\\t\r\n]/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
};

const withUnauthorizedHandler = async <T>(
  options: CreateIdpOAuthConsentTransportOptions,
  operation: () => Promise<T>,
): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      options.onUnauthorized?.();
    }
    throw error;
  }
};

const IDP_FEDERATION_PATH = '/api/v1/auth/federation';
const PROVIDER_ID = /^[a-z0-9-]+$/;

// Federation buttons follow the server configuration: the IdP lists the providers whose credentials
// are set, so none is shown by default and enabling one is an env change. Any failure shows none.
// `query` keeps the `continue`/`returnUrl` continuation on the start redirect.
export const fetchFederationProviders = async (
  query: string,
): Promise<AuthUiFederationProvider[]> => {
  try {
    const response = await apiFetchResponse(`${IDP_FEDERATION_PATH}/providers`, { method: 'GET' });
    if (!response.ok) return [];
    const data = (await response.json()) as { providers?: unknown };
    if (!Array.isArray(data?.providers)) return [];
    return data.providers
      .filter(
        (entry): entry is { id: string; label: string } =>
          typeof entry?.id === 'string' && PROVIDER_ID.test(entry.id) && typeof entry?.label === 'string',
      )
      .map(({ id, label }) => ({ id, label, startHref: `${IDP_FEDERATION_PATH}/${id}/start${query}` }));
  } catch {
    return [];
  }
};
