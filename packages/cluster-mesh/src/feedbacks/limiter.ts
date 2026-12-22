import { FEEDBACKS_WRITE_LIMIT_PER_MINUTE } from './contract.js';
import type { FeedbacksWriteLimiter } from './storage.js';

/** Fixed-window limiter: at most `limit` writes per account and per minute, by the injected clock. */
export const createFeedbacksWriteLimiter = (options: {
  readonly limit?: number;
  readonly now?: () => number;
} = {}): FeedbacksWriteLimiter => {
  const limit = options.limit ?? FEEDBACKS_WRITE_LIMIT_PER_MINUTE;
  const now = options.now ?? Date.now;
  const windows = new Map<string, { readonly minute: number; count: number }>();
  return Object.freeze({
    async consume(accountId: string): Promise<boolean> {
      const minute = Math.floor(now() / 60_000);
      const current = windows.get(accountId);
      if (!current || current.minute !== minute) {
        windows.set(accountId, { minute, count: 1 });
        return true;
      }
      if (current.count >= limit) return false;
      current.count += 1;
      return true;
    },
  });
};
