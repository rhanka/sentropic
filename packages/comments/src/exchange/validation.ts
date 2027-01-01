import { ExchangeError, type ExchangeErrorCode } from './types.js';

export type Fields = Record<string, unknown>;
const encoder = new TextEncoder();
export const bytes = (value: string): number => encoder.encode(value).length;
export const hidden = /[\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180d\u3164\uffa0]/u;
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cs}]/u;
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const stableIdPattern = /^[a-z0-9][a-z0-9._:-]{0,95}$/i;

export function fail(path: string, code: ExchangeErrorCode = 'invalid'): never {
  throw new ExchangeError(code, path || "$");
}

export function record(value: unknown, path: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path);
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) fail(path);
  return value as Fields;
}

export function fields(value: unknown, path: string, allowed: readonly string[]): Fields {
  const object = record(value, path);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(fieldPath(path, key), 'unknown-field');
  }
  return object;
}

export const fieldPath = (path: string, key: string): string => path ? path + '.' + key : key;

export function list(value: unknown, path: string, min: number, max: number,
  code: ExchangeErrorCode = 'invalid'): unknown[] {
  if (!Array.isArray(value) || value.length < min) fail(path);
  if (value.length > max) fail(path, code);
  return value;
}

export function string(value: unknown, path: string, max: number, line = false, visible = true): string {
  if (typeof value !== 'string' || !value || controls.test(value) ||
      (line && /[\r\n\u2028\u2029]/u.test(value)) || (visible && hidden.test(value))) fail(path);
  let length = 0;
  for (const _ of value) {
    if (++length > max) fail(path);
  }
  return value;
}

export function anchor(value: unknown, path: string): string {
  const id = string(value, path, 160, true);
  if (/\s/u.test(id)) fail(path);
  return id;
}

export function stableId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !stableIdPattern.test(value)) fail(path);
  return value;
}

export function once(seen: Set<string>, id: string, path: string): void {
  if (seen.has(id)) fail(path, 'duplicate');
  seen.add(id);
}

export function escapeJson(json: string): string {
  return json.replace(/[<>&\u2028\u2029]|\p{Cf}|[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180d\u3164\uffa0]/gu,
    character => character.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}
