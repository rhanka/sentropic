// The runner and the node adapter share these read-only checks.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function remoteControlKillFlagFile(root: string): string {
  return join(root, 'remote-control', 'kill');
}

export function readRemoteControlKillFlag(root: string): { readonly kill: boolean; readonly at?: string } {
  const file = remoteControlKillFlagFile(root);
  if (!existsSync(file)) return { kill: false };
  try {
    const obj = JSON.parse(readFileSync(file, 'utf8')) as { at?: unknown };
    return typeof obj.at === 'string' ? { kill: true, at: obj.at } : { kill: true };
  } catch {
    return { kill: true };
  }
}

export const SERVING_STATE_FILENAME = 'serving.json' as const;
export type ServingDisabledReason = 'revocation-ack-unconfirmed' | 'down';

export interface ServingStateRead {
  readonly serving: boolean;
  readonly reason?: ServingDisabledReason;
  readonly requiresFreshUp: boolean;
}

export function resolveShareServingStatePath(root: string): string {
  return join(root, 'remote-control', SERVING_STATE_FILENAME);
}

// A missing file means the runner was never latched. An unreadable decision denies access.
export function readRemoteControlServingState(root: string): ServingStateRead {
  const file = resolveShareServingStatePath(root);
  if (!existsSync(file)) return { serving: true, requiresFreshUp: false };
  try {
    const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (record && typeof record === 'object' && !Array.isArray(record) &&
        'version' in record && record.version === 1 && 'serving' in record && record.serving === true) {
      return { serving: true, requiresFreshUp: false };
    }
    if (record && typeof record === 'object' && 'version' in record && record.version === 1 &&
        'serving' in record && record.serving === false && 'reason' in record && record.reason === 'down') {
      return { serving: false, reason: 'down', requiresFreshUp: true };
    }
  } catch { /* Keep serving disabled. */ }
  return { serving: false, reason: 'revocation-ack-unconfirmed', requiresFreshUp: true };
}
