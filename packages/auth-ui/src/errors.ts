import type { AuthUiError, AuthUiErrorCode, AuthUiLabels } from './types.js';

export const createAuthUiError = (
  code: AuthUiErrorCode,
  message: string,
  options: { retryable?: boolean; retryAfterSeconds?: number; cause?: unknown } = {},
): AuthUiError => {
  const error = new Error(message) as AuthUiError;
  Object.defineProperties(error, {
    name: { value: 'AuthUiError', enumerable: true },
    code: { value: code, enumerable: true },
    retryable: { value: options.retryable ?? false, enumerable: true },
    retryAfterSeconds: { value: options.retryAfterSeconds, enumerable: true },
    cause: { value: options.cause, enumerable: false },
  });
  return error;
};

export const normalizeAuthEmail = (email: string): string => email.trim().toLowerCase();

/**
 * Fill a `{minutes}` label template from a server wait, rounded up to whole
 * minutes. Without a server wait, use the number-free fallback label instead
 * of inventing a one-minute wait.
 */
export const formatRateLimitedRetry = (
  template: string, retryAfterSeconds: number | undefined, noWaitTemplate?: string,
): string => {
  if (retryAfterSeconds === undefined) {
    return noWaitTemplate ?? template.replace(/\s*\{minutes\}/g, '').trim();
  }
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return template.replace('{minutes}', String(minutes));
};

/** Localized refusal for any screen: minutes up to 90 minutes, whole hours above. */
export const formatRateLimitedError = (
  labels: Pick<AuthUiLabels,
    'registerErrorRateLimited' | 'registerErrorRateLimitedHours' | 'registerErrorRateLimitedNoWait'>,
  retryAfterSeconds: number | undefined,
): string => retryAfterSeconds !== undefined && retryAfterSeconds > 90 * 60
  ? labels.registerErrorRateLimitedHours.replace('{hours}', String(Math.ceil(retryAfterSeconds / 3600)))
  : formatRateLimitedRetry(
      labels.registerErrorRateLimited, retryAfterSeconds, labels.registerErrorRateLimitedNoWait);
