import { canonicalJson, scalarString, sha256 as compileSha256 } from '../../shared/canonical.js';
export { compileSha256 };

export class CompileContractError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'CompileContractError'; }
}
const fail = (): never => { throw new CompileContractError('invalid_recipe'); };
export const compileCanonicalJson = (value: unknown): string => canonicalJson(value, fail);
export const compileJsonDigest = (value: unknown): string =>
  compileSha256(new TextEncoder().encode(compileCanonicalJson(value)));
export function normalizeCompilePath(path: string): string {
  scalarString(path, fail);
  const normalized = path.normalize('NFC');
  if (!normalized || normalized.startsWith('/') || /[\\:\u0000-\u001f\u007f]/u.test(normalized)
    || normalized.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new CompileContractError('invalid_source_path');
  }
  return normalized;
}
export function compileDecodeBase64(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) return fail();
  const binary = atob(value);
  if (btoa(binary) !== value) return fail();
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
export function compileSri(sha256: string): string {
  if (!/^[a-f0-9]{64}$/u.test(sha256)) return fail();
  return 'sha256-' + btoa(sha256.match(/../gu)!.map(byte => String.fromCharCode(parseInt(byte, 16))).join(''));
}
