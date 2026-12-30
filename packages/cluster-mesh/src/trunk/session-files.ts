import { TRUNK_DAY1_RECORD_MAX_BYTES } from './wire.js';

export const SESSION_FILE_PIECE_BYTES = 4096;
export const SESSION_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const SESSION_IMAGE_MAX_BYTES = 1536 * 1024;
export const SESSION_FILE_MAX_COUNT = 4;
export const SESSION_FILE_TEXT_BYTES = 3400;
export const SESSION_FILE_TYPES = ['image', 'pdf', 'text', 'office'] as const;
export type SessionFileType = typeof SESSION_FILE_TYPES[number];

export type SessionExtension<T extends string> = { v: 1; t: T; ch: number; s: number };
type Envelope = SessionExtension<'x-sx-file'>;
type Upload = { upload: string };
export type SessionFileStart = {
  name: string; size: number; sha256: string; epoch: number; grantExpiresAtMs: number;
};
type Piece = Upload & { kind: 'piece'; n: number; of: number; dataB64: string };
export type SessionFilePiece = Piece & (SessionFileStart | { name?: never });
export type SessionFileRequest = Envelope & (SessionFilePiece | (Upload & { kind: 'drop' }));

export const SESSION_FILE_REFUSALS = [
  'file-type', 'file-large', 'file-many', 'file-text', 'file-full', 'file-gone', 'file-cut',
  'not-controller', 'excluded', 'session-busy', 'question-open', 'channel-not-ready',
] as const;
export type SessionFileRefusal = typeof SESSION_FILE_REFUSALS[number];
export type SessionFileReply = Upload & (
  { kind: 'got'; next: number } | { kind: 'kept'; file: string; name: string } |
  { kind: 'refused'; reason: SessionFileRefusal }
);
export type SessionFileResponse = Envelope & SessionFileReply;

const integer = (v: unknown, min: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
export const sessionFileId = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_-]{22}$/.test(v);
export const sessionFileName = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-z0-9_-][a-z0-9._-]{0,63}$/.test(v);
export const sessionKeys = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));
export const SESSION_EXTENSION_KEYS = ['v', 't', 'ch', 's', 'kind'] as const;
export function sessionExtension(v: unknown, type: string): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) &&
    't' in v && v.t === type && 'v' in v && v.v === 1 &&
    'ch' in v && integer(v.ch, 2) && 's' in v && integer(v.s, 1);
}

export const sessionExtensionFits = (v: unknown) =>
  Buffer.byteLength(JSON.stringify(v)) <= TRUNK_DAY1_RECORD_MAX_BYTES;

const uploadKeys = [...SESSION_EXTENSION_KEYS, 'upload'];
const pieceKeys = [...uploadKeys, 'n', 'of', 'dataB64'];
const firstKeys = [...pieceKeys, 'name', 'size', 'sha256', 'epoch', 'grantExpiresAtMs'];

export function isSessionFileRequest(v: unknown): v is SessionFileRequest {
  if (!sessionExtension(v, 'x-sx-file') || typeof v.upload !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,64}$/.test(v.upload)) return false;
  if (v.kind === 'drop') return sessionKeys(v, uploadKeys);
  if (v.kind !== 'piece' || !integer(v.n, 0) || !integer(v.of, 1) ||
      typeof v.dataB64 !== 'string' || v.dataB64.length > 5464 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(v.dataB64)) return false;
  if (v.n !== 0) return sessionKeys(v, pieceKeys);
  return sessionKeys(v, firstKeys) && typeof v.name === 'string' && v.name.length > 0 && v.name.length <= 1024 &&
    integer(v.size, 0) && typeof v.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(v.sha256) &&
    integer(v.epoch, 1) && integer(v.grantExpiresAtMs, 1) && sessionExtensionFits(v);
}

export function isSessionFileResponse(v: unknown): v is SessionFileResponse {
  if (!sessionExtension(v, 'x-sx-file') || typeof v.upload !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,64}$/.test(v.upload)) return false;
  switch (v.kind) {
    case 'got': return sessionKeys(v, [...uploadKeys, 'next']) && integer(v.next, 1) &&
      Number(v.next) <= SESSION_FILE_MAX_BYTES / SESSION_FILE_PIECE_BYTES;
    case 'kept': return sessionKeys(v, [...uploadKeys, 'file', 'name']) && sessionFileId(v.file) && sessionFileName(v.name);
    case 'refused': return sessionKeys(v, [...uploadKeys, 'reason']) && SESSION_FILE_REFUSALS.some(reason => v.reason === reason);
    default: return false;
  }
}
