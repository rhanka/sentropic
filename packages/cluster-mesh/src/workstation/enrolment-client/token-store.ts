import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomicSecretFile } from '../profile/store.js';

export interface StoredWorkstationAuthToken {
  readonly version: 1;
  readonly issuer: string;
  readonly clientId: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
  readonly scopes: readonly string[];
}

export const AUTH_TOKEN_FILENAME = 'auth-token.json';

export function resolveAuthTokenPath(stateRootDir: string): string {
  return join(stateRootDir, AUTH_TOKEN_FILENAME);
}

export function saveAuthToken(stateRootDir: string, token: StoredWorkstationAuthToken): string {
  const path = resolveAuthTokenPath(stateRootDir);
  writeAtomicSecretFile(path, `${JSON.stringify(token, null, 2)}\n`);
  return path;
}

export function loadAuthToken(stateRootDir: string): StoredWorkstationAuthToken | null {
  const path = resolveAuthTokenPath(stateRootDir);
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  if (
    raw.version !== 1 ||
    typeof raw.issuer !== 'string' ||
    typeof raw.clientId !== 'string' ||
    typeof raw.accessToken !== 'string' ||
    typeof raw.expiresAtMs !== 'number' ||
    !Array.isArray(raw.scopes)
  ) {
    throw new Error('auth-token-corrupt');
  }
  return raw as unknown as StoredWorkstationAuthToken;
}

export function deleteAuthToken(stateRootDir: string): void {
  rmSync(resolveAuthTokenPath(stateRootDir), { force: true });
}

export function isAuthTokenExpired(
  token: StoredWorkstationAuthToken,
  nowMs = Date.now(),
  skewMs = 30_000,
): boolean {
  return token.expiresAtMs <= nowMs + skewMs;
}
