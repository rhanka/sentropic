import type { ClaudeEvents, Reading, Receipt } from './claude-picker/contract.ts';

const fields = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, ...keys: string[]): value is Record<string, unknown> =>
  fields(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const matches = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value);
const oneOf = (value: unknown, words: string[]) => typeof value === 'string' && words.includes(value);
const id = (value: unknown) => matches(value, /^[A-Za-z0-9_-]{21}[AQgw]$/u);
const off = ['tool', 'version', 'no-guard', 'route', 'layout', 'denied'];
const block = ['busy', 'queued', 'card', 'draft', 'recent-human', 'unsafe-screen'];
const refusal = [...off, ...block, 'not-controller', 'revoked', 'deadline', 'stale', 'conflict', 'unchanged',
  'reread-required', 'timeout'];
const doubt = ['control-lost', 'lost-link', 'timeout', 'unproved', 'unclean'];

function model(value: Record<string, unknown>) {
  const { provider } = value;
  return id(value.id) && matches(value.name, /^[\x20-\x7E]{1,48}$/u) &&
    exact(provider, 'key', 'name') && provider.key === 'anthropic' && provider.name === 'Anthropic';
}

function level(value: unknown) {
  return exact(value, 'token', 'label') && matches(value.token, /^[a-z][a-z0-9-]{0,15}$/u) &&
    matches(value.label, /^[\x20-\x7E]{1,24}$/u);
}

function current(value: unknown) {
  return exact(value, 'model', 'level') && exact(value.model, 'id', 'name', 'provider') &&
    model(value.model) && (value.level === null || level(value.level));
}

function receipt(value: unknown, pending: boolean): value is Receipt {
  if (!fields(value) || !matches(value.orderId, /^[1-9]\d*:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u) ||
      !positive(Number(String(value.orderId).split(':', 1)[0]))) return false;
  if (value.disposition === 'pending') return pending && exact(value, 'orderId', 'disposition');
  if (value.disposition === 'refused' || value.disposition === 'uncertain') {
    return exact(value, 'orderId', 'disposition', 'reason') &&
      oneOf(value.reason, value.disposition === 'refused' ? refusal : doubt);
  }
  return exact(value, 'orderId', 'disposition', 'revision', 'current') &&
    oneOf(value.disposition, ['inspected', 'applied']) && id(value.revision) && current(value.current);
}

export function isClaudeReading(value: unknown): value is Reading {
  if (!exact(value, 'streamId', 'sequence', 'data') || value.streamId !== 'view:claude' || !positive(value.sequence)) return false;
  const data = value.data;
  if (!exact(data, 'availability', 'reason', 'revision', 'expiresAtMs', 'current', 'choices', 'change')) return false;
  const change = data.change;
  if (!exact(change, 'ready', 'reason') || typeof change.ready !== 'boolean' ||
      (change.ready ? change.reason !== null : !oneOf(change.reason, [...off, ...block, 'not-controller', 'stale'])) ||
      (change.reason === 'stale' && data.availability !== 'inspect')) return false;
  if (data.availability !== 'ready') {
    const valid = data.availability === 'busy' ? oneOf(data.reason, block) :
      data.availability === 'unavailable' ? oneOf(data.reason, off) : data.availability === 'inspect' && data.reason === null;
    return valid && (data.reason === null || data.reason === change.reason) &&
      data.revision === null && data.expiresAtMs === null &&
      exact(data.current, 'model', 'level') && data.current.model === null && data.current.level === null &&
      Array.isArray(data.choices) && data.choices.length === 0;
  }
  if (data.reason !== null || !id(data.revision) || !positive(data.expiresAtMs) || !current(data.current) ||
      !Array.isArray(data.choices) || data.choices.length > 16) return false;
  const ids = new Set<unknown>();
  const names = new Set<unknown>();
  for (const row of data.choices) {
    if (!exact(row, 'id', 'name', 'provider', 'levels') || !model(row) || ids.has(row.id) || names.has(row.name) ||
        !Array.isArray(row.levels) || row.levels.length > 8 || !row.levels.every(level) ||
        new Set(row.levels.map(item => item.token)).size !== row.levels.length) return false;
    ids.add(row.id);
    names.add(row.name);
  }
  const selected = (data.current as NonNullable<Reading['data']['current']>);
  const row = data.choices.find(row => row.id === selected.model?.id || row.name === selected.model?.name);
  return !row || row.id === selected.model?.id && row.name === selected.model?.name &&
    (!selected.level || row.levels.some((item: { token: string }) => item.token === selected.level?.token));
}

export function isClaudeResult(value: unknown): value is Parameters<ClaudeEvents['result']>[0] {
  return exact(value, 'streamId', 'sequence', 'data') && value.streamId === 'view:claude-result' &&
    positive(value.sequence) && receipt(value.data, false);
}

export function claudeBootstrap(value: Record<string, unknown>): Parameters<ClaudeEvents['bootstrap']>[0] | undefined {
  const { claude, claudeReceipts } = value;
  if ((claude !== null && !isClaudeReading(claude)) || !Array.isArray(claudeReceipts) || claudeReceipts.length > 64) return;
  const seen = new Set<string>();
  const receipts: Receipt[] = [];
  for (const entry of claudeReceipts) {
    if (!receipt(entry, true) || seen.has(entry.orderId)) return;
    seen.add(entry.orderId);
    receipts.push(entry);
  }
  return { claude, claudeReceipts: receipts };
}
