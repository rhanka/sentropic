import {
  SESSION_EXTENSION_KEYS, SESSION_FILE_MAX_BYTES, SESSION_FILE_MAX_COUNT, SESSION_FILE_TYPES,
  sessionExtension, sessionKeys, type SessionExtension, type SessionFileType,
} from './session-files.js';

type Envelope = SessionExtension<'x-sx-options'>;
export type SessionOptionsQuery = Envelope & { kind: 'query' };
export type SessionFilesOption = {
  types: readonly SessionFileType[];
  maxFiles: typeof SESSION_FILE_MAX_COUNT;
  maxBytes: typeof SESSION_FILE_MAX_BYTES;
};
export type SessionOptionsState = Envelope & { kind: 'state'; revision: number; files?: SessionFilesOption };

export function isSessionOptionsQuery(v: unknown): v is SessionOptionsQuery {
  return sessionExtension(v, 'x-sx-options') && v.kind === 'query' && sessionKeys(v, SESSION_EXTENSION_KEYS);
}

export function isSessionOptionsState(v: unknown): v is SessionOptionsState {
  if (!sessionExtension(v, 'x-sx-options') || v.kind !== 'state' ||
      !Number.isSafeInteger(v.revision) || Number(v.revision) < 1) return false;
  const keys = [...SESSION_EXTENSION_KEYS, 'revision'];
  if (!Object.hasOwn(v, 'files')) return sessionKeys(v, keys);
  if (!sessionKeys(v, [...keys, 'files']) || !v.files || typeof v.files !== 'object') return false;
  const files = v.files as Record<string, unknown>;
  return sessionKeys(files, ['types', 'maxFiles', 'maxBytes']) && files.maxFiles === SESSION_FILE_MAX_COUNT &&
    files.maxBytes === SESSION_FILE_MAX_BYTES && Array.isArray(files.types) &&
    files.types.length > 0 && files.types.length <= SESSION_FILE_TYPES.length &&
    new Set(files.types).size === files.types.length &&
    Array.from(files.types).every(type => SESSION_FILE_TYPES.some(known => known === type));
}
