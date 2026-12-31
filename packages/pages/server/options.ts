import { databaseUrl, endpoint, limit, parsePagesOwnDomains, parsePagesPublicSettings } from './validation.ts';
import { validateIssuer } from './adapters/oidc.ts';
import { parseS3Config } from './adapters/s3.ts';
import { pagesCommentsConfigured } from './comments/comments.ts';
import { parsePagesConfig } from './handler.ts';
import { pagesArtifactsMode, parseArtifactOptions } from './v1/artifacts.ts';
import { approvedV0Import } from './v1/cutover.ts';

function secretKey(name: string, value = '') {
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9_-]{43}$/.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value)) return Buffer.from(value, 'base64');
  throw new Error(name);
}

export type OwnDomainPolicy = { refusedDomains: readonly string[]; accepts(name: string): boolean };

export function parsePagesOptions(env: Record<string, string | undefined>, ownDomainPolicy?: OwnDomainPolicy) {
  const config = parsePagesConfig(env);
  const { origin: site, host: siteHost, oidcIssuer } = config;
  const mode = pagesArtifactsMode(env.PAGES_ARTIFACTS);
  const readerKey = secretKey('READER_TICKET_HMAC_KEY', env.READER_TICKET_HMAC_KEY);
  const sessionOptions = {
    siteOrigin: site, issuer: oidcIssuer, adminEmails: env.ADMIN_EMAILS,
    sessionEncryptionKey: secretKey('SESSION_ENCRYPTION_KEY', env.SESSION_ENCRYPTION_KEY),
    previousSessionEncryptionKey: env.PREVIOUS_SESSION_ENCRYPTION_KEY === undefined ? undefined :
      secretKey('PREVIOUS_SESSION_ENCRYPTION_KEY', env.PREVIOUS_SESSION_ENCRYPTION_KEY),
  };
  const artifacts = parseArtifactOptions(env, mode, config);
  // Absent: every page is private.
  if (env.PAGES_PUBLIC_BASE !== undefined && !artifacts) throw new Error('PAGES_PUBLIC_BASE');
  const publicSettings = parsePagesPublicSettings(siteHost, env);
  const ownDomainsNamespace = parsePagesOwnDomains(env, ownDomainPolicy !== undefined);
  const legacy = artifacts ? undefined : {
    storage: parseS3Config(env),
    maxPagesPerUser: limit('PAGES_MAX_PAGES_PER_USER', env.PAGES_MAX_PAGES_PER_USER, 50),
    uploadAttemptsPerHour: limit('PAGES_UPLOAD_ATTEMPTS_PER_HOUR', env.PAGES_UPLOAD_ATTEMPTS_PER_HOUR, 20),
    lookupAttemptsPerHour: limit('PAGES_LOOKUP_ATTEMPTS_PER_HOUR', env.PAGES_LOOKUP_ATTEMPTS_PER_HOUR, 30),
  };
  validateIssuer(oidcIssuer.replace(/\/$/, ''));
  for (const name of ['DATABASE_URL', 'PAGES_SESSION_DATABASE_URL', 'PAGES_V0_COMMENTS_DATABASE_URL']) {
    if (env[name] && !(artifacts && name === 'DATABASE_URL')) databaseUrl(name, env[name]);
  }
  const comments = {
    PAGES_COMMENTS: env.PAGES_COMMENTS,
    DATABASE_URL: artifacts ? env.DATABASE_URL : env.PAGES_V0_COMMENTS_DATABASE_URL || env.DATABASE_URL,
    COMMENTS_CURSOR_KEY: env.COMMENTS_CURSOR_KEY,
  };
  if (pagesCommentsConfigured(comments)) secretKey('COMMENTS_CURSOR_KEY', comments.COMMENTS_CURSOR_KEY);
  const mcp = {
    PAGES_MCP_ISSUER: env.PAGES_MCP_ISSUER,
    PAGES_MCP_RESOURCE: env.PAGES_MCP_RESOURCE,
    PAGES_MCP_JWKS_URI: env.PAGES_MCP_JWKS_URI,
  };
  for (const [name, value] of Object.entries(mcp)) {
    if (value !== undefined && (value || name !== 'PAGES_MCP_JWKS_URI')) endpoint(name, value, 'mcp');
  }
  return {
    site, siteHost, mode, artifacts, ...publicSettings, ownDomainsNamespace, ownDomainPolicy, comments, mcp,
    followSending: env.PAGES_FOLLOW_SENDING !== 'off',
    confirmLinks: env.PAGES_CONFIRM_LINKS === 'on',
    sessionRegistry: env.PAGES_SESSION_DATABASE_URL,
    importApproval: artifacts?.importApproval ?? approvedV0Import(env),
    readerKey, sessionOptions,
    legacy,
  } as const;
}

export type PagesOptions = ReturnType<typeof parsePagesOptions>;
