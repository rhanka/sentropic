// Sharing from an authorized phone: one closed body each way, `x-phone` and `x-phone-result` on channel 0.
import { trunkLabelJcsBytes } from './labels.js';

/** The limit of one HTTP body and of one link record before its length prefix. */
export const PHONE_MAX_BYTES = 8192;
/** One fresh lowercase UUIDv4 per call. */
export const PHONE_CALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** What a workstation can refuse with. The site adds its own codes over HTTP. */
export const phoneCodes = ['bad', 'large', 'code', 'proof', 'automatic', 'no-key', 'blocked', 'site-ended', 'pair-ended', 'busy',
  'expired', 'changed', 'unavailable', 'uncertain'] as const;
const phoneTools = ['claude', 'codex', 'gemini', 'agy', 'vibe', 'muse', 'opencode'] as const;
export type PhoneCode = typeof phoneCodes[number];
export type PhoneRow = readonly [sid: string, generation: string, incarnation: string, tool: typeof phoneTools[number] | null,
  kind: 'conversation' | 'terminal', bulk: boolean, name: string];
export type PhoneGrants = readonly (readonly [sid: string, shareRevision: string])[];
type Calls = {
  check: [Record<string, never>, { allowed: false } | { allowed: true; fingerprint: string }];
  begin: [{ code: string }, { nonce: string; user: string }];
  allow: [{ nonce: string; id: string; client: string; attestation: string }, { fingerprint: string }];
  list: [Record<string, never>, { scope: string; stamp: string; nonce: string; id: string; rows: readonly PhoneRow[];
    kept: number; excluded: number; other: number }];
  share: [{ nonce: string; pick: string; id: string; client: string; auth: string; signature: string; user: string | null },
    { grants: PhoneGrants }];
  undo: [{ grants: PhoneGrants }, { removed: number }];
};
export type PhoneOp = keyof Calls;
export type PhoneArgs<O extends PhoneOp> = Calls[O][0];
export type PhoneValue<O extends PhoneOp> = Calls[O][1];
export type PhoneRequest = { [O in PhoneOp]: { op: O; args: PhoneArgs<O> } }[PhoneOp];
export type PhoneReply = { [O in PhoneOp]: { op: O; value: PhoneValue<O> } }[PhoneOp] | { op: PhoneOp; code: PhoneCode };

type Check = (value: unknown) => boolean;
const exact = (shape: Record<string, Check>): Check => value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === Object.keys(shape).length &&
  Object.entries(shape).every(([key, check]) => Object.hasOwn(value, key) && check((value as Record<string, unknown>)[key]));
const text = (pattern: RegExp): Check => value => typeof value === 'string' && pattern.test(value);
/** Canonical unpadded base64url: the unused bits of the last character are zero. */
export const isPhoneBytes = (value: unknown, min: number, max = min): value is string => typeof value === 'string' &&
  /^(?:[\w-]{4})*(?:[\w-][AQgw]|[\w-]{2}[AEIMQUYcgkosw048])?$/.test(value) && value.length * 3 >> 2 >= min && value.length * 3 >> 2 <= max;
const bytes = (min: number, max = min): Check => value => isPhoneBytes(value, min, max);
const oneOf = (options: readonly unknown[]): Check => value => options.includes(value);
const count: Check = value => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 65535;
const sid = text(/^n-[0-9a-f]{32}$/), part = text(/^[A-Za-z0-9._:-]{1,64}$/), hash = text(/^[0-9a-f]{64}$/);
const nonce = bytes(32), user = bytes(16), id = bytes(1, 1023), client = bytes(1, 1024), print = text(/^[0-9a-f]{16}$/);
/** At most 64 tuples, strictly ascending by session. */
const sorted = (min: number, ...cells: Check[]): Check => value => Array.isArray(value) && value.length >= min && value.length <= 64 &&
  value.every((item, i) => Array.isArray(item) && item.length === cells.length && cells.every((check, j) => check(item[j])) &&
    (i === 0 || value[i - 1][0] < item[0]));

/** One line of plain text: no control or invisible character, no path. */
export const isPhoneName = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' &&
  [...value].length <= 40 && trunkLabelJcsBytes(value) <= 64 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
  !/(?:^|[\s=:(,"'])\/(?:\S|$)|[A-Za-z]:[\\/]|\\\\|file:\/\//i.test(value);

const grants = sorted(1, sid, user);
const shapes: Record<PhoneOp, readonly [Check, Check]> = {
  check: [exact({}), value => exact({ allowed: oneOf([false]) })(value) || exact({ allowed: oneOf([true]), fingerprint: print })(value)],
  begin: [exact({ code: text(/^[A-HJ-NP-Z2-9]{10}$/) }), exact({ nonce, user })],
  allow: [exact({ nonce, id, client, attestation: bytes(1, 3072) }), exact({ fingerprint: print })],
  list: [exact({}), exact({ scope: hash, stamp: hash, nonce, id, kept: count, excluded: count, other: count,
    rows: sorted(0, sid, part, part, oneOf([null, ...phoneTools]), oneOf(['conversation', 'terminal']), oneOf([true, false]), isPhoneName) })],
  share: [exact({ nonce, pick: value => value === 'all' || sid(value), id, client, auth: bytes(37, 1024), signature: bytes(8, 72),
    user: value => value === null || user(value) }), exact({ grants })],
  undo: [exact({ grants }), exact({ removed: count })],
};
const shapeOf = (value: unknown) => {
  const op = value !== null && typeof value === 'object' && (value as { op?: unknown }).op;
  return typeof op === 'string' && Object.hasOwn(shapes, op) ? { op: oneOf([op]), call: shapes[op as PhoneOp] } : undefined;
};
export function isPhoneRequest(value: unknown): value is PhoneRequest {
  const shape = shapeOf(value);
  return !!shape && exact({ op: shape.op, args: shape.call[0] })(value);
}
export function isPhoneReply(value: unknown): value is PhoneReply {
  const shape = shapeOf(value);
  return !!shape && (exact({ op: shape.op, value: shape.call[1] })(value) || exact({ op: shape.op, code: oneOf(phoneCodes) })(value));
}
