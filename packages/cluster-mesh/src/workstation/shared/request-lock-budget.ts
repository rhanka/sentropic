/**
 * Minimal AsyncLocalStorage carrier matching h2a `runtime/handover/mutation.js`
 * `withRequestLockBudget` / `currentRequestLockBudget` so verbatim
 * `shared/locks.ts` preserves deadline/signal propagation without pulling in
 * the handover mutation engine.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestLockBudget {
  readonly deadline: number;
  readonly signal?: AbortSignal;
}

const requestLockBudget = new AsyncLocalStorage<RequestLockBudget>();

export function withRequestLockBudget<T>(budget: RequestLockBudget, fn: () => T): T {
  return requestLockBudget.run(budget, fn);
}

export function currentRequestLockBudget(): RequestLockBudget | undefined {
  return requestLockBudget.getStore();
}
