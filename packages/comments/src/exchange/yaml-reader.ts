import { exchangeSchema, validateExchange, type Rule } from './schema.js';
import { EXCHANGE_LIMITS, ExchangeError, type ExchangeFile } from './types.js';
import { bytes, fieldPath } from './validation.js';
import { writeExchange } from './yaml-writer.js';

type Frame = { value: Record<string, unknown> | unknown[]; rule: Rule; path: string; indent: number };
const maxIntegerDigits = String(Number.MAX_SAFE_INTEGER).length;

function scalar(rule: Rule, input: string, path: string, line: number): unknown {
  if (rule.kind === 'string') {
    if (!/^"(?:[^"\\\u0000-\u001f]|\\.)*"$/.test(input)) throw new ExchangeError('not-allowed', path, line);
    try { return JSON.parse(input) as string; }
    catch { throw new ExchangeError('not-allowed', path, line); }
  }
  if (!/^[A-Za-z0-9./:-]+$/.test(input)) throw new ExchangeError('not-allowed', path, line);
  if (rule.kind === 'number')
    return input.length <= maxIntegerDigits && /^(?:0|[1-9]\d*)$/.test(input) ? Number(input) : input;
  if (rule.kind === 'true') return input === 'true' ? true : input;
  return input;
}

function decode(input: string | Uint8Array): string {
  if ((typeof input === 'string' ? bytes(input) : input.byteLength) > EXCHANGE_LIMITS.bytes)
    throw new ExchangeError('too-large', '$');
  if (typeof input === 'string') {
    if (/\p{Cs}/u.test(input)) throw new ExchangeError('not-allowed', '$');
    return input.replace(/^\ufeff/, '');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input).replace(/^\ufeff/, '');
  } catch {
    throw new ExchangeError('not-allowed', '$');
  }
}

export function readExchange(input: string | Uint8Array): ExchangeFile {
  const root: Record<string, unknown> = {};
  const stack: Frame[] = [{ value: root, rule: exchangeSchema, path: '', indent: 0 }];
  const lines = new Map<string, number>();
  const source = decode(input).split(/\r?\n/);
  let seenFormat = false;
  let messageCount = 0;
  for (let index = 0; index < source.length; index++) {
    const line = index + 1;
    const raw = source[index];
    if (/^ *$/.test(raw)) continue;
    const indent = /^ */.exec(raw)![0].length;
    let tail = raw.slice(indent);
    if (indent % 2 || raw.includes('\t') || raw.includes('\r')) throw new ExchangeError('not-allowed', '$', line);
    if (tail.startsWith('#')) continue;
    if (!seenFormat && (indent || !tail.startsWith('format:'))) throw new ExchangeError('not-comments', 'format', line);
    while (stack.length > 1 && stack.at(-1)!.indent > indent) stack.pop();
    let frame = stack.at(-1)!;
    if (frame.indent !== indent) throw new ExchangeError('not-allowed', frame.path || '$', line);
    if (frame.rule.kind === 'list' && Array.isArray(frame.value)) {
      if (!tail.startsWith('- ')) throw new ExchangeError('not-allowed', frame.path, line);
      const path = frame.path + '[' + frame.value.length + ']';
      if (frame.value.length >= frame.rule.max || (frame.path.endsWith('.messages') && ++messageCount > EXCHANGE_LIMITS.messages))
        throw new ExchangeError(frame.rule.count ? 'too-many' : 'invalid', path, line);
      lines.set(path, line);
      tail = tail.slice(2);
      const item = frame.rule.item;
      if (item.kind !== 'map') {
        frame.value.push(scalar(item, tail, path, line));
        continue;
      }
      const value: Record<string, unknown> = {};
      frame.value.push(value);
      frame = { value, path, rule: item, indent: indent + 2 };
      stack.push(frame);
    }
    const match = /^([a-z]+):(?: (.+))?$/.exec(tail);
    if (!match || frame.rule.kind !== 'map' || Array.isArray(frame.value))
      throw new ExchangeError('not-allowed', frame.path || '$', line);
    const [, key, inputValue] = match;
    const path = fieldPath(frame.path, key);
    const rule = Object.hasOwn(frame.rule.keys, key) ? frame.rule.keys[key] : undefined;
    if (!rule) throw new ExchangeError('unknown-field', path, line);
    if (Object.hasOwn(frame.value, key)) throw new ExchangeError('duplicate', path, line);
    lines.set(path, line);
    if (rule.kind === 'map' || rule.kind === 'list') {
      if (inputValue !== undefined) throw new ExchangeError('not-allowed', path, line);
      const value = rule.kind === 'map' ? {} : [];
      frame.value[key] = value;
      stack.push({ value, rule, path, indent: frame.indent + 2 });
    } else {
      if (inputValue === undefined) throw new ExchangeError('invalid', path, line);
      const value = scalar(rule, inputValue, path, line);
      frame.value[key] = value;
      try { rule.check(value, path); }
      catch (error) {
        if (error instanceof ExchangeError) throw new ExchangeError(error.code, error.path, line);
        throw error;
      }
    }
    seenFormat = true;
  }
  if (!seenFormat) throw new ExchangeError('not-comments', 'format');
  try { validateExchange(root); }
  catch (error) {
    if (!(error instanceof ExchangeError) || !error.path) throw error;
    let path = error.path;
    while (path && !lines.has(path)) path = path.replace(/(?:\.[^.[\]]+|\[\d+\]|^[^.[]+)$/, '');
    throw new ExchangeError(error.code, error.path, lines.get(path) ?? lines.get('output') ?? 1);
  }
  writeExchange(root);
  return root;
}
