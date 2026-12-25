import type { PluginFacts } from './pane-file.js';
import type { Fields } from './claude-record.js';

export const PANE_SAMPLE_MS = 30000;

export type Loop = 'armed' | 'suspended' | 'none';
export interface PaneFacts {
  status?: string;
  plugin?: PluginFacts;
  model?: unknown;
  refused?: unknown;
  now?: number;
  finished?: boolean;
  loop?: Loop;
  latest?: Fields;
  progress?: number;
}

const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;

export function freshPlugin({ plugin, latest }: PaneFacts) {
  if (typeof latest?.timestamp === 'string' && plugin && plugin.mtimeMs < Date.parse(latest.timestamp)) return;
  return plugin;
}

/** Only closed words and minute timestamps cross the summary boundary. */
export function pane({ plugin, refused, now = Date.now(), model, status, finished, loop, latest, progress }: PaneFacts) {
  const timestamp = typeof latest?.timestamp === 'string' ? Date.parse(latest.timestamp) || 0 : 0;
  const turn = freshPlugin({ plugin, latest });
  const stop = turn?.stop ?? 0;
  const interrupted = !!turn?.interrupt && turn.interrupt >= stop;
  const stopped = stop > (turn?.failure ?? 0);
  const valid = stopped && !interrupted;
  const afterStop = latest?.type !== 'system' && timestamp > stop;
  const commands = valid && positive(turn?.tasks) && !afterStop && (turn?.piece ?? 0) <= stop;
  if (loop !== 'suspended' && stopped && positive(turn?.crons)) loop = 'armed';
  if (loop === 'none' && !(valid && turn?.crons === 0)) loop = undefined;
  const context = finished ? undefined : plugin?.context;
  const measured = context !== undefined && Number.isInteger(context) && context >= 0 && context <= 100;
  const pending = (!(turn?.interrupt || turn?.failure) || valid) && latest?.type === 'system' && latest.subtype === 'turn_duration' &&
    (positive(latest.pendingBackgroundAgentCount) || positive(latest.pendingWorkflowCount));
  const activity = finished ? 'finished' :
    status === 'waiting' ? 'waiting_human' :
    commands && (status === 'shell' || status === 'busy' || status === 'idle') ? 'waiting_background' :
    pending && (status === 'busy' || status === 'idle') ? 'waiting_background' :
    status === 'shell' && interrupted ? 'waiting_background' :
    status === 'busy' ? 'working' : status === 'idle' ? 'idle' : 'unknown';
  const at = Math.max(progress ?? 0, timestamp, plugin?.piece ?? 0);
  const safeModel = typeof model === 'string' && model.length <= 64 &&
    /^claude-(?:(?:opus|sonnet|haiku|fable)(?:-\d{1,2}){1,2}|\d{1,2}(?:-\d{1,2})?-(?:opus|sonnet|haiku|fable))(?:-\d{8}|-latest)?(?:\[1m\])?$/.test(model);
  return { activity, ...windows(finished ? undefined : plugin?.quota ?? refused, now), ...(measured ? { contextUsed: context } : {}),
    ...(safeModel ? { model: model.split('[')[0] } : {}), ...(loop ? { loop } : {}),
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
