import { createMcpAuth, McpAuthError, type McpAuth, type McpAuthContext } from '@sentropic/mcp-auth';
import { fromRemoteJwks, type TokenKeySource } from '@sentropic/oauth-verify';
import { decodeProtectedHeader } from 'jose';
import { ARTIFACT_READ_SCOPE, ARTIFACT_WRITE_SCOPE, type ArtifactActor } from '../ports.ts';

// The two scopes the Pages MCP resource server recognizes. They are the same
// strings the tool manifest gates on, so tools/list and tools/call filter on
// the verified token scopes without a second spelling.
export const pagesMcpScopes = [ARTIFACT_READ_SCOPE, ARTIFACT_WRITE_SCOPE] as const;

export function resolvePagesMcpResource(
  siteOrigin: string,
  env: Record<string, string | undefined>,
): string {
  const raw = env.PAGES_MCP_RESOURCE ?? `${siteOrigin}/api/v1/mcp/apps/pages`;
  return raw.replace(/\/+$/u, '');
}

export function resolvePagesMcpIssuer(
  oidcIssuer: string,
  env: Record<string, string | undefined>,
): string {
  return (env.PAGES_MCP_ISSUER ?? oidcIssuer).replace(/\/+$/u, '');
}

type PagesMcpAuthOptions = {
  siteOrigin: string;
  oidcIssuer: string;
  env?: Record<string, string | undefined>;
  // Test override: verify against an in-memory key instead of the remote JWKS.
  keySource?: TokenKeySource;
};

export function createPagesMcpAuth({ siteOrigin, oidcIssuer, env = {}, keySource }: PagesMcpAuthOptions): {
  mcp: McpAuth;
  resource: string;
  issuer: string;
} {
  const resource = resolvePagesMcpResource(siteOrigin, env);
  const issuer = resolvePagesMcpIssuer(oidcIssuer, env);
  const source = keySource ?? (env.PAGES_MCP_JWKS_URI
    ? fromRemoteJwks(env.PAGES_MCP_JWKS_URI)
    : undefined);
  const mcp = createMcpAuth({
    resource,
    authorizationServers: [issuer],
    // An agent asks for what this document lists. `offline_access` lets it renew its connection; no tool requires it.
    scopesSupported: [...pagesMcpScopes, 'offline_access'],
    ...(source ? { keySource: source } : {}),
  });
  return { mcp, resource, issuer };
}

// Verify a Pages MCP request and map the claims onto the artifact actor.
// Besides the kit checks (signature, iss, aud), the Pages layer requires a
// numeric exp in the future and a non-empty sub, and pins the token algorithm
// to the issuer's EdDSA — the same posture as the site bearer path in
// server/adapters/oidc.ts. Failures throw McpAuthError so the caller answers
// 401 with the RFC 9728 WWW-Authenticate challenge.
export async function verifyPagesMcpActor(mcp: McpAuth, request: Request): Promise<ArtifactActor> {
  const auth = await mcp.verify(request);
  const token = /^Bearer\s+(.+)$/iu.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  let alg: string | undefined;
  try {
    alg = decodeProtectedHeader(token).alg;
  } catch {
    throw new McpAuthError(401, 'invalid_token', 'Access token header is invalid.');
  }
  if (alg !== 'EdDSA') throw new McpAuthError(401, 'invalid_token', 'Unsupported token algorithm.');
  const exp = auth.claims.exp as unknown;
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= Date.now() / 1000) {
    throw new McpAuthError(401, 'invalid_token', 'Token exp must be a number in the future.');
  }
  if (typeof auth.sub !== 'string' || !auth.sub ||
      typeof auth.claims.sub !== 'string' || !auth.claims.sub) {
    throw new McpAuthError(401, 'invalid_token', 'Token sub is required.');
  }
  return pagesMcpActor(auth);
}

// Map verified MCP claims onto the artifact actor the tool executor gates on.
// The commit path checks iss/sub/exp/scopes plus directory approval; the email
// fields are best-effort (access tokens may not carry them) and admin stays
// off for MCP actors.
export function pagesMcpActor(auth: McpAuthContext): ArtifactActor {
  const claims = auth.claims;
  const email = typeof claims.email === 'string' ? claims.email : '';
  const name = typeof claims.name === 'string' ? claims.name : '';
  return {
    iss: claims.iss,
    sub: auth.sub,
    email,
    emailVerified: claims.email_verified === true,
    name,
    exp: claims.exp,
    admin: false,
    scopes: auth.scopes,
  };
}
