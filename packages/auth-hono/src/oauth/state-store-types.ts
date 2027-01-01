import type { JWK, KeyLike } from 'jose';

export type OauthTokenType = 'access_token' | 'id_token';

export interface OauthClientRecord {
  id: string;
  clientId: string;
  clientSecretHash: string | null;
  name: string;
  redirectUris: string[];
  allowedScopes: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: 'client_secret_basic' | 'none' | (string & {});
  dpopBoundAccessTokens: boolean;
  requirePkce: boolean;
  tenantId: string | null;
  ownerUserId: string | null;
  /**
   * B3: per-client minimum ACR (null/undefined = no policy, zero change for
   * existing clients). When `urn:sentropic:loa:passkey-fresh`, authorize forces
   * re-authentication and refuses bearer sessions with `access_denied`.
   */
  requiredAcr?: string | null;
  /**
   * L1a: bounded refresh session-age window in seconds (28800-43200).
   * null/undefined = no bounded-session policy. Malformed stored values map to -1.
   */
  refreshMaxSessionAgeSeconds?: number | null;
  /** A1: false = tenant-less consent is allowed for this client (default true in DB). */
  requireTenant?: boolean;
  /**
   * C1: per-client subject allowlist (empty/undefined = no restriction).
   * Enforced at authorize before consent with `access_denied`.
   */
  allowedUserIds?: string[] | null;
  /**
   * RFC 8707 resource-indicator allowlist for the `authorization_code` flow (BR-39l Lot 2).
   * Additive, default-deny: an empty/absent allowlist means the client may NOT request any
   * `resource` (any value ⇒ `invalid_target`). Mirrors `ServiceClientRecord.resourceIndicators`.
   */
  resourceIndicators?: string[];
  /**
   * Per-client policy: true = IdP login screen prioritizes one-click e-mail magic-link sign-in
   * instead of WebAuthn or 6-digit-code registration. Default off (false).
   */
  magicLinkSignIn?: boolean;
  /**
   * Allowlisted metadata-document provisioning: the approved document URL and the digest of its
   * security-relevant fields at the last check. Null/absent on a hand-registered static client.
   */
  clientMetadataDocumentUrl?: string | null;
  clientMetadataDocumentDigest?: string | null;
  clientMetadataCheckedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthCodePayload {
  offlineGrantId?: string;
  issuer?: string;
  audience?: string;
  sessionId?: string | null;
  clientId: string;
  userId: string;
  tenantId: string | null;
  redirectUri: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  dpopJkt: string | null;
  amr?: string[] | null;
  nonce: string | null;
  /**
   * RFC 8707 resource sealed at authorize time (BR-39l Lot 2). When present, it becomes the
   * access-token `aud`; the token-leg `resource` (if sent) MUST equal it. Absent ⇒ default-aud
   * (userinfo URL), byte-identical to auth-hono 0.5.0.
   */
  resource?: string | null;
  acr: string;
  authTime: Date;
  expiresAt: Date;
  createdAt: Date;
}

export interface TokenMeta {
  refreshFamilyId?: string | null;
  jti: string;
  tokenType: OauthTokenType;
  clientId: string;
  userId: string;
  tenantId: string | null;
  scope: string;
  audience: string;
  dpopJkt: string | null;
  acr?: string | null;
  amr?: string[] | null;
  expiresAt: Date;
  createdAt: Date;
}

export interface DpopProofRecord {
  jti: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface ServiceClientRecord {
  id: string;
  clientId: string;
  clientSecretHash: string;
  displayName: string | null;
  allowedScopes: string[];
  resourceIndicators: string[];
  dpopBoundAccessTokens: boolean;
  tenantId: string | null;
  secretRotatedAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
  /**
   * RFC 8693 token-exchange policy (2-IdP). Default-deny: absent/null means the client
   * cannot perform token exchange. The `immo-mcp-workload` exchange-only client carries
   * an enabled policy with `allowClientCredentials: false`.
   */
  exchangePolicy?: ServiceClientExchangePolicy | null;
}

/**
 * Issuer-side default-deny exchange policy for one confidential service client (2-IdP).
 * Every list is an exact-match allowlist; a request value must select an allowed entry,
 * never create one. No wildcards.
 */
export interface ServiceClientExchangePolicy {
  enabled: boolean;
  allowedSubjectClients: string[];
  allowedSubjectAudiences: string[];
  allowedTargetAudiences: string[];
  actorSub: string;
  allowedScopes: string[];
  maxTtlSeconds: number;
  environment?: string | null;
  allowClientCredentials: boolean;
}

export const TOKEN_EXCHANGE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';

export const TOKEN_EXCHANGE_SUBJECT_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

export const TOKEN_EXCHANGE_REQUESTED_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

export const TOKEN_EXCHANGE_MAX_TTL_SECONDS = 300;

export interface OauthStateStorePort {
  findAuthCode?(code: string): Promise<AuthCodePayload | null>;
  findClient(clientId: string): Promise<OauthClientRecord | null>;
  /** Insert an approved dynamic client or return the concurrent insert. Runs in the consent transaction. */
  saveAssistantClient?(client: OauthClientRecord): Promise<OauthClientRecord>;
  findServiceClient?(clientId: string): Promise<ServiceClientRecord | null>;
  saveAuthCode(code: string, payload: AuthCodePayload, ttlSec: number): Promise<void>;
  consumeAuthCode(code: string): Promise<AuthCodePayload | null>;
  saveTokenMeta(jti: string, meta: TokenMeta, ttlSec: number): Promise<void>;
  findTokenMeta(jti: string): Promise<TokenMeta | null>;
  revokeToken(jti: string): Promise<boolean>;
  isTokenRevoked(jti: string): Promise<boolean>;
  recordDpopJti(jti: string, expiresAt: Date): Promise<boolean>;
  purgeExpired(): Promise<number>;
}

export type JwksPublicJwk = JWK & {
  alg?: 'EdDSA' | (string & {});
  crv: 'Ed25519' | (string & {});
  kid?: string;
  kty: 'OKP' | (string & {});
  use?: 'sig' | (string & {});
  x: string;
};

export interface JwksKeyRecord {
  kid: string;
  alg: 'EdDSA' | (string & {});
  crv: 'Ed25519' | (string & {});
  publicJwk: JwksPublicJwk;
  privateKey?: KeyLike | Uint8Array;
  active: boolean;
  createdAt: Date;
  rotatedAt: Date | null;
}

export interface JwksPort {
  getActiveKey(): Promise<JwksKeyRecord | null>;
  findKeyByKid(kid: string): Promise<JwksKeyRecord | null>;
  listPublicKeys(): Promise<JwksKeyRecord[]>;
}
