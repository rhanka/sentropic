import { createMcpAuth, McpAuthError, protectedResourceMetadataUrl } from '@sentropic/mcp-auth';
import { fromJwksPort, verifyAccessToken, type TokenKeySource } from '@sentropic/oauth-verify';

import { env } from '../../config/env';
import { createJwksAdapter } from '../../services/auth/jwks-adapter';
import { resolveOAuthIssuer } from '../auth/oauth';
import { PRODUCT_API_SCOPES } from './product-discovery';

import { productErrorResponse } from '../../services/product/envelope';

export const PRODUCT_API_REQUIRED_SCOPE = 'product:read' as const;

export interface ProductPrincipal {
  readonly sub: string;
  readonly tid: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly jti: string;
  readonly jkt: string | null;
}

export type ProductAuthOutcome =
  | { readonly ok: true; readonly principal: ProductPrincipal }
  /** RFC 6750 refusal: the response already carries the `WWW-Authenticate` challenge. */
  | { readonly ok: false; readonly kind: 'challenge'; readonly response: Response }
  /** Authenticated but under-scoped: the route answers a product envelope (403). */
  | { readonly ok: false; readonly kind: 'scope'; readonly missing: readonly string[] };

export interface ProductAuthenticator {
  authenticate: (request: Request, requiredScopes?: readonly string[]) => Promise<ProductAuthOutcome>;
  readonly resource: string;
}

// Bind the verifier and the public metadata to the same deployment origins.
// The IdP may live on a different origin from both product and MCP.
export const productOrigins = () => ({
  apiOrigin: new URL(process.env.SENTROPIC_CLUSTER_ORIGIN || env.MCP_RESOURCE_URI
    || process.env.API_BASE_URL || resolveOAuthIssuer()).origin,
  issuer: process.env.SENTROPIC_CLUSTER_ISSUER || env.MCP_AUTHORIZATION_SERVER_URL || resolveOAuthIssuer(),
});

interface VerificationOptions {
  issuer: string;
  resource: string;
  keySource: TokenKeySource;
}

export const createProductAuthenticator = (options?: VerificationOptions): ProductAuthenticator => {
  const { issuer, resource, keySource } = options ?? {
    issuer: productOrigins().issuer,
    resource: `${productOrigins().apiOrigin}/api/v1`,
    keySource: fromJwksPort(createJwksAdapter()),
  };
  const auth = createMcpAuth({ resource, authorizationServers: [issuer], keySource,
    scopesSupported: [...PRODUCT_API_SCOPES], requireTid: true });

  const refusal = (status: 401 | 403): ProductAuthOutcome => {
    const result = productErrorResponse({ status, code: status === 401 ? 'INVALID_TOKEN' : 'ACCESS_DENIED',
      message: 'A valid product API credential is required.', remediation: 'stp login' });
    const headers = new Headers(result.headers);
    if (status === 401) headers.set('WWW-Authenticate',
      `Bearer realm="sentropic-product", resource_metadata="${protectedResourceMetadataUrl(resource)}"`);
    return { ok: false, kind: 'challenge', response: Response.json(result.body, { status, headers }) };
  };

  return {
    resource,
    async authenticate(request, requiredScopes = [PRODUCT_API_REQUIRED_SCOPE]) {
      let verified;
      try {
        verified = await auth.verify(request, { requiredScopes: [] });
      } catch (error) {
        if (error instanceof McpAuthError && error.status === 403) return refusal(403);
        // The verifier folds invalid signatures and audience mismatches into one 401.
        // Only a signed, unexpired token from this issuer can yield the wrong-audience 403.
        const token = request.headers.get('authorization')?.match(/^(?:Bearer|DPoP) (\S+)$/iu)?.[1];
        if (token) {
          const signed = await verifyAccessToken({ token, keySource, issuer }).catch(() => null);
          if (signed && signed.aud !== resource) return refusal(403);
        }
        return refusal(401);
      }
      const { sub, tid, clientId, scopes, jkt, claims } = verified;
      const jti = claims.jti;
      if (!sub.trim() || !tid?.trim() || typeof jti !== 'string' || !jti.trim() || claims.aud !== resource) {
        return refusal(403);
      }
      const missing = requiredScopes.filter(scope => !scopes.includes(scope));
      if (missing.length) return { ok: false, kind: 'scope', missing };
      return { ok: true, principal: { sub, tid, clientId, scopes, jti, jkt } };
    },
  };
};
