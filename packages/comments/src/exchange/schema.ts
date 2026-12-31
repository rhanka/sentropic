import { EXCHANGE_FORMAT, EXCHANGE_LIMITS as limits, type ExchangeFile } from './types.js';
import { anchor, bytes, fail, fieldPath, fields, list, once, stableId, string, uuidPattern } from './validation.js';

type Check = (value: unknown, path: string) => unknown;
type MapRule = { kind: 'map'; keys: Record<string, Rule> };
type ListRule = { kind: 'list'; item: Rule; min: number; max: number; count?: true };
export type Rule = MapRule | ListRule | { kind: 'string' | 'token' | 'number' | 'true'; check: Check };
const map = (keys: MapRule['keys']): MapRule => ({ kind: 'map', keys });
const array = (item: Rule, max: number, count?: true): ListRule => ({ kind: 'list', item, min: 1, max, count });
const scalar = (kind: 'string' | 'token' | 'number' | 'true', check: Check): Rule => ({ kind, check });
const text = (max: number, line = false, visible = true) =>
  scalar('string', (value, path) => string(value, path, max, line, visible));
const matching = (regex: RegExp) => scalar('token', (value, path) => {
  if (typeof value !== 'string' || !regex.test(value)) fail(path);
});
const oneOf = (...options: string[]) => scalar('token', (value, path) => {
  if (typeof value !== 'string' || !options.includes(value)) fail(path);
});
const number = (min: number, max: number) => scalar('number', (value, path) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) fail(path);
});
const yes = scalar('true', (value, path) => { if (value !== true) fail(path); });
const uuid = matching(uuidPattern);
const id = scalar('string', anchor);
const date = scalar('token', (value, path) => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) fail(path);
  const time = Date.parse(value);
  if (Number.isNaN(time) || new Date(time).toISOString() !== value) fail(path);
});
const rev = number(1, limits.rev);

export const exchangeSchema = map({
  format: scalar('token', (value, path) => {
    if (value === EXCHANGE_FORMAT) return;
    fail(path, typeof value === 'string' && /^comments-exchange\/[0-9]+$/.test(value)
      ? 'unknown-version' : 'not-comments');
  }),
  output: oneOf('full', 'shareable'),
  removed: number(0, Number.MAX_SAFE_INTEGER),
  document: map({ id, version: text(128), title: text(300, true) }),
  threads: array(map({
    id: uuid, created: date, version: text(128), state: oneOf('open', 'closed'), rev,
    place: map({ kind: oneOf('document', 'block', 'text'), block: id, also: array(id, 31),
      row: id, column: id, quote: text(1024, false, false), label: text(200, true) }),
    messages: array(map({
      id: uuid, deleted: yes, name: text(80, true), key: uuid, created: date, rev, edited: date, agent: yes,
      choice: array(map({ id: scalar('string', stableId), words: text(300, true) }), 12),
      text: text(limits.textBytes, false, false),
    }), limits.messages, true),
  }), limits.threads, true),
});

function check(rule: Rule, value: unknown, path: string): void {
  switch (rule.kind) {
    case 'map': {
      const object = fields(value, path, Object.keys(rule.keys));
      for (const [key, field] of Object.entries(object)) check(rule.keys[key], field, fieldPath(path, key));
      break;
    }
    case 'list': {
      const items = list(value, path, rule.min, rule.max, rule.count ? 'too-many' : 'invalid');
      for (let index = 0; index < items.length; index++) check(rule.item, items[index], path + '[' + index + ']');
      break;
    }
    default: rule.check(value, path);
  }
}

function requireFields(object: object, path: string, keys: string): void {
  for (const key of keys.split(' ')) {
    if (!Object.hasOwn(object, key)) fail(fieldPath(path, key));
  }
}

function onlyFields(object: object, path: string, keys: string): void {
  fields(object, path, keys.split(' '));
}

export function validateExchange(value: unknown): asserts value is ExchangeFile {
  check(exchangeSchema, value, '');
  const file = value as ExchangeFile;
  requireFields(file, '', 'format output document');
  requireFields(file.document, 'document', 'id title');
  if ((file.output === 'shareable') !== Object.hasOwn(file, 'removed')) fail('removed');
  const threads = new Set<string>();
  const messages = new Set<string>();
  for (const [i, thread] of (file.threads ?? []).entries()) {
    const path = 'threads[' + i + ']';
    requireFields(thread, path, 'id created state rev place');
    once(threads, thread.id, path + '.id');
    requireFields(thread.place, path + '.place', 'kind');
    const place = thread.place;
    if (place.kind === 'document') onlyFields(place, path + '.place', 'kind');
    else {
      requireFields(place, path + '.place', place.kind === 'text' ? 'quote label' : 'label');
      const anchors = new Set<string>();
      for (const [index, id] of (place.also ?? []).entries())
        once(anchors, id, path + '.place.also[' + index + ']');
      if (place.kind === 'block' && place.quote !== undefined)
        string(place.quote, path + '.place.quote', 200, false, false);
    }
    for (const [j, message] of (thread.messages ?? []).entries()) {
      const item = path + '.messages[' + j + ']';
      requireFields(message, item, 'id');
      once(messages, message.id, item + '.id');
      if (messages.size > limits.messages) fail(item, 'too-many');
      if ('deleted' in message) {
        onlyFields(message, item, 'id deleted');
        continue;
      }
      requireFields(message, item, 'name key created rev');
      if ((message.rev > 1) !== Object.hasOwn(message, 'edited')) fail(item + '.edited');
      if (!message.choice && !message.text) fail(item + '.text');
      const picked = new Set<string>();
      for (const [k, choice] of (message.choice ?? []).entries()) {
        const option = item + '.choice[' + k + ']';
        requireFields(choice, option, 'id words');
        once(picked, choice.id.toLowerCase(), option + '.id');
      }
      const words = message.choice?.map(choice => choice.words).join('\n');
      const body = [words, message.text].filter(Boolean).join('\n\n');
      if (bytes(body) > limits.textBytes) fail(item + '.text');
    }
  }
}
