import { isAbsolute } from 'node:path';

export type FunctionName = 'pages' | 'remote';
type Environment = Record<string, string | undefined>;

export interface FunctionConfig {
  readonly name: FunctionName;
  /** Directory of the installed product, loaded by the thread only. */
  readonly root: string;
  readonly memoryMb: number;
  /** Pages listens where the host says. Remote reads its two ports itself. */
  readonly port?: number;
  /** Everything the thread will see as `process.env`. */
  readonly env: Readonly<Record<string, string>>;
}

export interface JointConfig {
  readonly functions: readonly FunctionConfig[];
  readonly healthPort: number;
  /** Names (never values) that look like Pages settings but are not in its list. */
  readonly unknown: readonly string[];
}

/** Every variable the Pages server reads; `tests/config.test.ts` compares it with the sources. */
export const pagesVariables: readonly string[] = [
  'PUBLIC_URL', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'SESSION_TTL_HOURS', 'ADMIN_EMAILS',
  'SESSION_ENCRYPTION_KEY', 'PREVIOUS_SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'COMMENTS_CURSOR_KEY',
  'DATABASE_URL', 'PAGES_SESSION_DATABASE_URL', 'PAGES_V0_COMMENTS_DATABASE_URL',
  'PAGES_RAW_BASE', 'PAGES_ARTIFACTS', 'PAGES_ARTIFACTS_BROWSER_UPLOAD', 'PAGES_COMMENTS',
  'PAGES_MAX_PAGES_PER_USER', 'PAGES_UPLOAD_ATTEMPTS_PER_HOUR', 'PAGES_LOOKUP_ATTEMPTS_PER_HOUR',
  'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID',
  'PAGES_MCP_ISSUER', 'PAGES_MCP_JWKS_URI', 'PAGES_MCP_RESOURCE',
  'PAGES_V1_S3_ENDPOINT', 'PAGES_V1_S3_REGION', 'PAGES_V1_S3_BUCKET',
  'PAGES_V1_S3_WRITER_ACCESS_KEY', 'PAGES_V1_S3_WRITER_SECRET_KEY',
  'PAGES_V1_S3_READER_ACCESS_KEY', 'PAGES_V1_S3_READER_SECRET_KEY',
  'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_PREFIX',
  'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY', 'S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY',
];

/** Not secret, and useful to both runtimes. */
const sharedVariables = ['HOME', 'NODE_ENV', 'TZ'];
const hostVariables = new Set([
  'JOINT_FUNCTIONS', 'JOINT_HEALTH_PORT', 'JOINT_PAGES_ROOT', 'JOINT_PAGES_PORT', 'JOINT_PAGES_MEMORY_MB',
  'JOINT_REMOTE_ROOT', 'JOINT_REMOTE_MEMORY_MB',
]);

const isPages = (name: string) => pagesVariables.includes(name);
// Remote refuses unknown REMOTE_* names and TRUSTED_PROXY_CIDRS itself: it must see them to do so.
const isRemote = (name: string) => name.startsWith('REMOTE_') || name === 'TRUSTED_PROXY_CIDRS';

function invalid(name: string, reason: string): never {
  throw new Error(`Invalid joint configuration: ${name} ${reason}`);
}

function integer(env: Environment, name: string, fallback: number, max: number): number {
  const raw = env[name] ?? String(fallback);
  const value = Number(raw);
  if (!/^[0-9]+$/u.test(raw) || value < 1 || value > max) invalid(name, `must be a whole number from 1 to ${max}`);
  return value;
}

function directory(env: Environment, name: string, fallback: string): string {
  const value = env[name] ?? fallback;
  return isAbsolute(value) ? value : invalid(name, 'must be an absolute path');
}

function readFunctions(env: Environment): FunctionName[] {
  const names = (env.JOINT_FUNCTIONS ?? '').split(',').map((name) => name.trim());
  const known = names.filter((name): name is FunctionName => name === 'pages' || name === 'remote');
  if (known.length !== names.length || new Set(known).size !== known.length) {
    invalid('JOINT_FUNCTIONS', 'must list pages, remote, or both, separated by a comma');
  }
  return known;
}

/**
 * Reads the configuration, then removes the settings of both functions from `env`:
 * from here on only the supervisor's memory holds them, for restarts.
 */
export function takeJointConfig(env: Environment): JointConfig {
  for (const name of Object.keys(env)) {
    if (name.startsWith('JOINT_') && !hostVariables.has(name)) invalid(name, 'is unsupported');
  }
  const pick = (owns: (name: string) => boolean) => Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && (owns(entry[0]) || sharedVariables.includes(entry[0]))));
  const healthPort = integer(env, 'JOINT_HEALTH_PORT', 9091, 65_535);
  const read: Record<FunctionName, () => FunctionConfig> = {
    pages: () => ({
      name: 'pages', root: directory(env, 'JOINT_PAGES_ROOT', '/srv/pages'),
      memoryMb: integer(env, 'JOINT_PAGES_MEMORY_MB', 448, 65_536),
      port: integer(env, 'JOINT_PAGES_PORT', 8081, 65_535), env: pick(isPages),
    }),
    remote: () => ({
      name: 'remote', root: directory(env, 'JOINT_REMOTE_ROOT', '/app'),
      memoryMb: integer(env, 'JOINT_REMOTE_MEMORY_MB', 256, 65_536), env: pick(isRemote),
    }),
  };
  const functions = readFunctions(env).map((name) => read[name]());
  if (functions.some(({ port }) => port === healthPort)) invalid('JOINT_HEALTH_PORT', 'is already used by Pages');
  const unknown = Object.keys(env).filter((name) => name.startsWith('PAGES_') && !isPages(name)).sort();
  for (const name of Object.keys(env)) {
    if (isPages(name) || isRemote(name) || unknown.includes(name)) delete env[name];
  }
  return { functions, healthPort, unknown };
}
