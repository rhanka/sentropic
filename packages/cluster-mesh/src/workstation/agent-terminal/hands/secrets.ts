// SPDX-License-Identifier: Apache-2.0
import { isProtectedLocalPath } from '../../../live/protected-payload.js';

const SECRET_FOLDERS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.azure', '.gcloud', '.password-store']);
const SECRET_FILES = new Set(['.git-credentials', '.pgpass', '.my.cnf', '.htpasswd', '.vault-token', 'kubeconfig',
  '.dockercfg', '.yarnrc.yml', '.boto', '.s3cfg', 'application_default_credentials.json']);
/** The shared rule `secret.*` also catches sources such as `secrets.ts`. Their text is masked like any other. */
const SOURCE = /^secrets?(?:\.[a-z0-9_-]+)*\.(?:[cm]?[jt]sx?|svelte|vue|go|rs|java|kt|rb|c|h|cc|cpp|cs|php|swift|sql|md)$/i;

/** Why this path, relative to the folder, is a secret; null when it is not. A secret folder covers what it holds. */
export function secretRule(relativePath: string, kind: 'file' | 'folder' = 'file'): string | null {
  const parts = relativePath.split('/').filter(Boolean);
  for (const [i, part] of parts.entries()) {
    const name = part.toLowerCase();
    if (name.startsWith('.env')) return 'path:dotenv';
    if (SECRET_FOLDERS.has(name)) return 'path:secret-folder';
    if (kind === 'folder' || i < parts.length - 1) continue;
    if (SECRET_FILES.has(name) || /^(?:service[-_]?account.*|.*[-_]credentials)\.json$/.test(name)) return 'path:credentials-file';
    if (name === 'config.json' && parts[i - 1]?.toLowerCase() === '.docker') return 'path:credentials-file';
    if (/\.pub(?:\.pem)?$/.test(name) || SOURCE.test(name)) continue;
    const shared = isProtectedLocalPath(relativePath);
    if (shared.protected) return shared.rule ?? 'path:secret-file';
  }
  return null;
}
