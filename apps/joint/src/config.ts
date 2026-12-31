import { isAbsolute } from 'node:path';
import { gamesVariables } from './games/settings.ts';

export type FunctionName = 'pages' | 'remote' | 'games';
type Environment = Record<string, string | undefined>;

interface FunctionSettings {
  readonly memoryMb: number;
  /** Heap cut for a thread, RSS cut for a process. */
  readonly memoryCutMb: number;
  /** Everything the function will see as `process.env`. */
  readonly env: Readonly<Record<string, string>>;
}

export type FunctionConfig = FunctionSettings & (
  | { readonly name: 'pages' | 'remote'; readonly root: string; readonly port?: number }
  | { readonly name: 'games'; readonly root?: never; readonly port: number }
);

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
  'PAGES_RAW_BASE', 'PAGES_PUBLIC_BASE', 'PAGES_OWN_DOMAINS', 'PAGES_ARTIFACTS', 'PAGES_ARTIFACTS_BROWSER_UPLOAD', 'PAGES_COMMENTS',
  'PAGES_REPORT_CONTACT', 'PAGES_FOLLOW_SENDING', 'PAGES_CONFIRM_LINKS',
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
  'JOINT_PAGES_MEMORY_CUT_MB', 'JOINT_REMOTE_ROOT', 'JOINT_REMOTE_MEMORY_MB', 'JOINT_REMOTE_MEMORY_CUT_MB',
  'JOINT_GAMES_PORT',
]);

const isPages = (name: string) => pagesVariables.includes(name);
// Remote refuses unknown REMOTE_* names and TRUSTED_PROXY_CIDRS itself: it must see them to do so.
const isRemote = (name: string) => name.startsWith('REMOTE_') || name === 'TRUSTED_PROXY_CIDRS';
const isGames = (name: string) => name.startsWith('GAMES_');
const allowedGames = new Set<string>(gamesVariables);

function invalid(name: string, reason: string): never {
  throw new Error(`Invalid joint configuration: ${name} ${reason}`);
}

function integer(env: Environment, name: string, fallback: number, max = 65_535, min = 1): number {
  const raw = env[name] ?? String(fallback);
  const value = Number(raw);
  if (!/^[0-9]+$/u.test(raw) || value < min || value > max) invalid(name, `must be a whole number from ${min} to ${max}`);
  return value;
}

/**
 * Kept free between the cut and the limit, so that the supervisor acts before Node does:
 * the largest rise measured between two readings, 55 MB, with some room.
 */
export const memoryMarginMb = 64;

function memory(env: Environment, prefix: string, fallback: number) {
  const memoryMb = integer(env, `${prefix}_MEMORY_MB`, fallback, 65_536, 2 * memoryMarginMb);
  const most = memoryMb - memoryMarginMb;
  return { memoryMb, memoryCutMb: integer(env, `${prefix}_MEMORY_CUT_MB`, most, most, memoryMarginMb) };
}

function directory(env: Environment, name: string, fallback: string): string {
  const value = env[name] ?? fallback;
  return isAbsolute(value) ? value : invalid(name, 'must be an absolute path');
}

function readFunctions(env: Environment): FunctionName[] {
  const names = (env.JOINT_FUNCTIONS ?? '').split(',').map((name) => name.trim());
  const known = names.filter((name): name is FunctionName => name === 'pages' || name === 'remote' || name === 'games');
  if (known.length !== names.length || new Set(known).size !== known.length) {
    invalid('JOINT_FUNCTIONS', 'must list pages, remote, or games, separated by commas');
  }
  return known;
}

/**
 * Reads the configuration, then removes function-specific settings from `env`:
 * from here on only the supervisor's memory holds them, for restarts.
 */
export function takeJointConfig(env: Environment): JointConfig {
  for (const name of Object.keys(env)) {
    if (name.startsWith('JOINT_') && !hostVariables.has(name)) invalid(name, 'is unsupported');
  }
  const pick = (owns: (name: string) => boolean) => Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && (owns(entry[0]) || sharedVariables.includes(entry[0]))));
  const healthPort = integer(env, 'JOINT_HEALTH_PORT', 9091);
  const read: Record<FunctionName, () => FunctionConfig> = {
    pages: () => ({
      name: 'pages', root: directory(env, 'JOINT_PAGES_ROOT', '/srv/pages'),
      ...memory(env, 'JOINT_PAGES', 448),
      port: integer(env, 'JOINT_PAGES_PORT', 8081), env: pick(isPages),
    }),
    remote: () => ({
      name: 'remote', root: directory(env, 'JOINT_REMOTE_ROOT', '/app'),
      ...memory(env, 'JOINT_REMOTE', 256), env: pick(isRemote),
    }),
    games: () => {
      const port = integer(env, 'JOINT_GAMES_PORT', 8082);
      const own: Record<string, string> = { GAMES_PORT: String(port) };
      if (env.NODE_ENV !== undefined) own.NODE_ENV = env.NODE_ENV;
      for (const [name, value] of Object.entries(env)) {
        if (allowedGames.has(name) && value !== undefined) own[name] = value;
      }
      return { name: 'games', port, memoryMb: 128, memoryCutMb: 256, env: own };
    },
  };
  const functions = readFunctions(env).map((name) => read[name]());
  const pagesPort = functions.find(({ name }) => name === 'pages')?.port;
  if (healthPort === pagesPort) invalid('JOINT_HEALTH_PORT', 'is already used by Pages');
  // Remote checks its own ports, 8080 and 9090 by default. Here they are only compared.
  const remotePorts = functions.some(({ name }) => name === 'remote')
    ? [Number(env.REMOTE_PUBLIC_PORT ?? 8080), Number(env.REMOTE_HEALTH_PORT ?? 9090)] : [];
  if (remotePorts.includes(healthPort)) invalid('JOINT_HEALTH_PORT', 'is already used by Remote');
  if (pagesPort !== undefined && remotePorts.includes(pagesPort)) invalid('JOINT_PAGES_PORT', 'is already used by Remote');
  const gamesPort = functions.find(({ name }) => name === 'games')?.port;
  if (gamesPort === healthPort) invalid('JOINT_GAMES_PORT', 'is already used by the joint health server');
  if (gamesPort !== undefined && gamesPort === pagesPort) invalid('JOINT_GAMES_PORT', 'is already used by Pages');
  if (gamesPort !== undefined && remotePorts.includes(gamesPort)) invalid('JOINT_GAMES_PORT', 'is already used by Remote');
  const unknown = Object.keys(env).filter((name) => name.startsWith('PAGES_') && !isPages(name)).sort();
  for (const name of Object.keys(env)) {
    if (isPages(name) || isRemote(name) || isGames(name) || unknown.includes(name)) delete env[name];
  }
  return { functions, healthPort, unknown };
}
