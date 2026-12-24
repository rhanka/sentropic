import type { Fields } from './claude-record.js';

export type Loop = 'armed' | 'suspended' | 'none';
export interface PaneFacts {
  status?: string;
  model?: unknown;
  refused?: unknown;
  now?: number;
  finished?: boolean;
  loop?: Loop;
  latest?: Fields;
  progress?: number;
}

const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;

/** Only closed words and minute timestamps cross the summary boundary. */
export function pane({ refused, now = Date.now(), model, status, finished, loop, latest, progress }: PaneFacts) {
  const pending = latest?.type === 'system' && latest.subtype === 'turn_duration' &&
    (positive(latest.pendingBackgroundAgentCount) || positive(latest.pendingWorkflowCount));
  const activity = finished ? 'finished' :
    status === 'waiting' ? 'waiting_human' :
    pending && (status === 'busy' || status === 'idle') ? 'waiting_background' :
    status === 'busy' ? 'working' : status === 'idle' ? 'idle' : 'unknown';
  const at = Math.max(progress ?? 0,
    typeof latest?.timestamp === 'string' ? Date.parse(latest.timestamp) || 0 : 0);
  const safeModel = typeof model === 'string' && model.length <= 64 &&
    /^claude-(?:(?:opus|sonnet|haiku)(?:-\d{1,2}){1,2}|\d{1,2}(?:-\d{1,2})?-(?:opus|sonnet|haiku))(?:-\d{8}|-latest)?(?:\[1m\])?$/.test(model);
  return { activity, ...windows(refused, now), ...(safeModel ? { model } : {}), ...(loop ? { loop } : {}),
    ...(positive(at) ? { lastProgressAt: Math.floor(at / 60000) * 60000 } : {}) };
}

export function windows(value: unknown, now: number) {
  const result: { kind: string; used: number; reset: number }[] = [];
  if (Array.isArray(value)) for (const item of value.slice(0, 3)) {
    const { kind, used, reset } = item ?? {};
    if (!['five_hour', 'seven_day', 'spend_limit'].includes(kind) || result.some(w => w.kind === kind) ||
        !Number.isFinite(used) || used < 0 || used > 100 || !positive(reset) || reset > 8.64e15) continue;
    const minute = Math.floor(reset / 60000) * 60000;
    if (minute > now) result.push({ kind, used, reset: minute });
  }
  return result.length ? { quota: result } : {};
}
