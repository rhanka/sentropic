import { jcsCanonicalize } from '../sessions/relay-wire.js';

export const CLAUDE_FRAME_BYTES = 8192;
export const claudeNames = ['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5'] as const;
export type ClaudeName = typeof claudeNames[number];
export const claudeLabels = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Xhigh', max: 'Max' } as const;
export type ClaudeToken = keyof typeof claudeLabels;
export type ClaudeLevel = { token: ClaudeToken; label: string };
export type ClaudeModel = { id: string; name: ClaudeName; provider: { key: 'anthropic'; name: 'Anthropic' } };
export type ClaudeChoice = ClaudeModel & { levels: ClaudeLevel[] };
export type ClaudeCurrent = { model: ClaudeModel | null; level: ClaudeLevel | null };
export const claudeOff = ['tool', 'version', 'no-guard', 'route', 'layout', 'denied'] as const;
const block = ['busy', 'queued', 'card', 'draft', 'recent-human', 'unsafe-screen'] as const;
const refusal = [...claudeOff, ...block, 'not-controller', 'revoked', 'deadline', 'stale', 'conflict', 'unchanged', 'reread-required', 'timeout'] as const;
const doubt = ['control-lost', 'lost-link', 'timeout', 'unproved', 'unclean'] as const;
export type ClaudeRefusal = typeof refusal[number];
export type ClaudeDoubt = typeof doubt[number];
export type ClaudeAction = { inspect: true } | { revision: string; model: string; allowReread?: boolean } |
  { revision: string; level: ClaudeToken };
export type ClaudeState = {
  availability: 'unavailable' | 'busy' | 'inspect' | 'ready';
  reason: typeof claudeOff[number] | typeof block[number] | null;
  revision: string | null;
  expiresAtMs: number | null;
  current: ClaudeCurrent;
  choices: ClaudeChoice[];
};
export type ClaudeFinal = { orderId: string } & (
  { disposition: 'inspected' | 'applied'; revision: string; current: ClaudeCurrent } |
  { disposition: 'refused'; reason: ClaudeRefusal } |
  { disposition: 'uncertain'; reason: ClaudeDoubt }
);
type Envelope = { v: 1; t: 'x-sx-claude'; s: number; ch: number; sid: string };
export type ClaudeQuery = Envelope & { kind: 'query' };
export type ClaudeOrder = Envelope & {
  kind: 'order'; epoch: number; orderId: string; grantExpiresAtMs: number; capRevision: number; action: ClaudeAction;
};
export type ClaudeInbound = ClaudeQuery | ClaudeOrder;
export type ClaudeOutbound = Envelope & ({ kind: 'state'; value: ClaudeState } | { kind: 'result'; receipt: ClaudeFinal });
export type ClaudeFrame = ClaudeInbound | ClaudeOutbound;

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const keys = (v: Record<string, unknown>, ...expected: string[]) =>
  Reflect.ownKeys(v).length === expected.length && expected.every(key => Object.hasOwn(v, key));
const match = (v: unknown, re: RegExp): v is string =>
  typeof v === 'string' && !/[^\x20-\x7e]/.test(v) && re.test(v);
const oneOf = <T extends string>(v: unknown, options: readonly T[]): v is T => options.some(option => option === v);
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const id = (v: unknown): v is string => match(v, /^[A-Za-z0-9_-]{21}[AQgw]$/);
const orderId = (v: unknown): v is string => match(v, /^[1-9][0-9]*:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/) &&
  positive(Number(v.split(':', 1)[0]));
const token = (v: unknown): v is ClaudeToken => typeof v === 'string' && Object.hasOwn(claudeLabels, v);
const level = (v: unknown): v is ClaudeLevel => object(v) && keys(v, 'token', 'label') &&
  token(v.token) && v.label === claudeLabels[v.token];
const model = (v: Record<string, unknown>) => id(v.id) && oneOf(v.name, claudeNames) &&
  object(v.provider) && keys(v.provider, 'key', 'name') && v.provider.key === 'anthropic' && v.provider.name === 'Anthropic';
const unique = (v: unknown[]) => new Set(v).size === v.length;
const levels = (v: unknown): v is ClaudeLevel[] => Array.isArray(v) && v.length <= 8 &&
  Array.from(v).every(level) && unique(v.map(item => item.token));
const current = (v: unknown): v is ClaudeCurrent => object(v) && keys(v, 'model', 'level') &&
  (v.model === null ? v.level === null : object(v.model) && keys(v.model, 'id', 'name', 'provider') &&
    model(v.model) && (v.level === null || level(v.level)));
const choice = (v: unknown): v is ClaudeChoice => object(v) && keys(v, 'id', 'name', 'provider', 'levels') &&
  model(v) && levels(v.levels);

export function isClaudeAction(v: unknown): v is ClaudeAction {
  if (!object(v)) return false;
  if (keys(v, 'inspect')) return v.inspect === true;
  if (!id(v.revision)) return false;
  if (keys(v, 'revision', 'level')) return token(v.level);
  return id(v.model) && (keys(v, 'revision', 'model') ||
    keys(v, 'revision', 'model', 'allowReread') && typeof v.allowReread === 'boolean');
}

function state(v: unknown): v is ClaudeState {
  if (!object(v) || !keys(v, 'availability', 'reason', 'revision', 'expiresAtMs', 'current', 'choices') ||
      !current(v.current) || !Array.isArray(v.choices) || v.choices.length > 16) return false;
  if (v.availability === 'ready') {
    if (v.reason !== null || !id(v.revision) || !positive(v.expiresAtMs) || !Array.from(v.choices).every(choice) ||
        !unique(v.choices.map(row => row.id)) || !unique(v.choices.map(row => row.name))) return false;
    const selected = v.current.model;
    const selectedLevel = v.current.level;
    if (!selected) return false;
    const row = v.choices.find(row => row.id === selected.id || row.name === selected.name);
    return !row || row.id === selected.id && row.name === selected.name &&
      (selectedLevel === null || row.levels.some((item: ClaudeLevel) => item.token === selectedLevel.token));
  }
  if (v.revision !== null || v.expiresAtMs !== null || v.current.model !== null || v.choices.length !== 0) return false;
  if (v.availability === 'unavailable') return oneOf(v.reason, claudeOff);
  if (v.availability === 'busy') return oneOf(v.reason, block);
  return v.availability === 'inspect' && v.reason === null;
}

function final(v: unknown): v is ClaudeFinal {
  if (!object(v) || !orderId(v.orderId)) return false;
  if (keys(v, 'orderId', 'disposition', 'reason')) return v.disposition === 'refused' ? oneOf(v.reason, refusal) :
    v.disposition === 'uncertain' && oneOf(v.reason, doubt);
  return keys(v, 'orderId', 'disposition', 'revision', 'current') && id(v.revision) &&
    (v.disposition === 'applied' || v.disposition === 'inspected') && current(v.current) && v.current.model !== null;
}

const envelope = ['v', 't', 's', 'ch', 'sid', 'kind'];
export function isClaudeFrame(v: unknown, direction: 'site-to-station'): v is ClaudeInbound;
export function isClaudeFrame(v: unknown, direction: 'station-to-site'): v is ClaudeOutbound;
export function isClaudeFrame(v: unknown, direction: 'site-to-station' | 'station-to-site'): v is ClaudeFrame;
export function isClaudeFrame(v: unknown, direction: 'site-to-station' | 'station-to-site'): v is ClaudeFrame {
  if (!object(v) || v.v !== 1 || v.t !== 'x-sx-claude' || !positive(v.s) ||
      !positive(v.ch) || v.ch < 2 || !match(v.sid, /^[\x20-\x7e]{1,36}$/)) return false;
  const valid = direction === 'site-to-station'
    ? v.kind === 'query' && keys(v, ...envelope) || v.kind === 'order' &&
      keys(v, ...envelope, 'orderId', 'epoch', 'grantExpiresAtMs', 'capRevision', 'action') &&
      positive(v.epoch) && orderId(v.orderId) && v.orderId.startsWith(v.epoch + ':') &&
      positive(v.grantExpiresAtMs) && positive(v.capRevision) && isClaudeAction(v.action)
    : direction === 'station-to-site' && (v.kind === 'state' && keys(v, ...envelope, 'value') && state(v.value) ||
      v.kind === 'result' && keys(v, ...envelope, 'receipt') && final(v.receipt));
  // The closed shapes above bound depth before the encoder runs.
  return valid && Buffer.byteLength(jcsCanonicalize(v)) <= CLAUDE_FRAME_BYTES;
}
