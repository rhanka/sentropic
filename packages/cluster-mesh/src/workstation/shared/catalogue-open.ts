import type { CatalogueClock, RemoteNativeInventory, RemoteNativeInventoryReader } from '../link/catalogue-watch.js';

// Allow three connect/list pairs of 250 ms each. Internal retries share the same budget.
const OPEN_BUDGET_MS = 1_500;

/** Only a complete, fresh inventory can establish a unique owner for an open. */
export async function readOpenOwner(
  read: RemoteNativeInventoryReader,
  target: { nativeId: string; socketPath: string; generation: string; incarnation: string },
  clock: CatalogueClock,
  env: Readonly<Record<string, string | undefined>> | undefined,
  watch: AbortSignal | undefined,
) {
  const request = new AbortController();
  const cancel = () => request.abort();
  const { signal } = request;
  const cancelled = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  const started = clock.now();
  const inTime = () => {
    const elapsed = clock.now() - started;
    return !signal.aborted && elapsed >= 0 && elapsed < OPEN_BUDGET_MS;
  };
  const timeout = clock.setTimeout(cancel, OPEN_BUDGET_MS);
  watch?.addEventListener('abort', cancel, { once: true });
  try {
    for (let attempt = 0; attempt < 3 && inTime(); attempt++) {
      let inventory: RemoteNativeInventory | null;
      try {
        inventory = await Promise.race([read({ env, signal }), cancelled]);
      } catch {
        continue;
      }
      if (!inventory || !inTime()) return null;
      const matches = inventory.sessions.filter(session => session.id === target.nativeId);
      const owner = matches[0];
      if (!owner && inventory.sessions.some(session => session.socketPath === target.socketPath)) return null;
      if (matches.length > 1 || (owner && (owner.status !== 'running' ||
          owner.generation !== target.generation || owner.incarnation !== target.incarnation))) return null;
      if (inventory.complete) return owner ?? null;
    }
    return null;
  } finally {
    watch?.removeEventListener('abort', cancel);
    clock.clearTimeout(timeout);
  }
}
