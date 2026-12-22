// Mirrored in h2a and h2a-runtime so either package can load independently.
export const H2A_WAKE_DEFER_ACTIVITY_DEFAULT_MS = 4000;
const holds = new WeakMap<object, Map<string, number>>();

export function deferTmuxActivity(
  scope: object, pane: string, clients: string | undefined,
  { now = Date.now(), windowMs = 0 }: { now?: number; windowMs?: number } = {},
): boolean {
  if (!Number.isSafeInteger(now) || !Number.isFinite(windowMs)) return true;
  const wait = Math.max(windowMs, H2A_WAKE_DEFER_ACTIVITY_DEFAULT_MS);
  const deadlines = holds.get(scope) ?? new Map<string, number>();
  for (const [target, until] of deadlines) if (until <= now) deadlines.delete(target);
  // Failure or detach supplies no rows. A blank attached row is corrupt.
  let invalid = false;
  for (const row of clients ? clients.replace(/\n$/, "").split("\n") : []) {
    const second = Number(row);
    if (!/^[1-9]\d*$/.test(row) || !Number.isSafeInteger(second) || second * 1000 > now) {
      invalid = true;
      continue;
    }
    // Input may have occurred at the very end of this second.
    const until = (second + 1) * 1000 + wait;
    if (until > (deadlines.get(pane) ?? now)) deadlines.set(pane, until);
  }
  if (deadlines.size) holds.set(scope, deadlines);
  return invalid || deadlines.has(pane);
}
