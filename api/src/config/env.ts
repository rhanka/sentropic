import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  PORT: z.coerce.number().default(8787),
  DATABASE_URL: z.string().default('postgres://app:app@postgres:5432/app'),
  // Optional DB TLS knobs (used by db/client.ts)
  DB_SSL_REJECT_UNAUTHORIZED: z.string().optional(),
  DB_SSL_CA_PEM: z.string().optional(),
  DB_SSL_CA_PEM_B64: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  MISTRAL_API_KEY: z.string().optional(),
  COHERE_API_KEY: z.string().optional(),
  // Meta Muse (BR75): MUSE_API_KEY is the CI secret name; MODEL_API_KEY
  // is the repo-root .env fallback (BR75-Q1).
  MUSE_API_KEY: z.string().optional(),
  MODEL_API_KEY: z.string().optional(),
  // GCP (Gemini-on-GCP / Model Garden, formerly Vertex AI) — config, not secrets.
  // The bearer is minted server-side from ADC (Application Default Credentials);
  // project/location travel as plain config. The `gcp` provider is treated as
  // AVAILABLE only when both GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION are
  // present (gated like the other optional providers); absence never crashes the
  // app. (Provider id renamed vertex→gcp — user decision 2026-06-02, Vertex AI
  // brand retired; the endpoint host stays aiplatform.googleapis.com.)
  GOOGLE_CLOUD_PROJECT: z.string().optional(),
  GOOGLE_CLOUD_LOCATION: z.string().optional(),
  // ADC source for service-account JSON local-dev / SA-key UAT. Honored by
  // google-auth-library's GoogleAuth (workload identity needs no value).
  // Delivered natively via the docker-compose api-service env passthrough; in
  // dev/UAT point it at the gitignored SA key under the workspace bind-mount,
  // e.g. GOOGLE_APPLICATION_CREDENTIALS=/workspace/.secrets/gcp-sa.json.
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-5.4-nano'),
  DOCUMENT_MODEL: z.string().default('gpt-5-nano'),
  TAVILY_API_KEY: z.string().optional(),
  // ---------------------------------------------------------------------------
  // Document storage (S3-compatible: MinIO dev/test, Scaleway Object Storage prod)
  // ---------------------------------------------------------------------------
  DOC_STORAGE_BUCKET: z.string().optional(),
  DOC_STORAGE_ENDPOINT: z.string().optional(),
  DOC_STORAGE_REGION: z.string().optional(),
  DOC_STORAGE_ACCESS_KEY: z.string().optional(),
  DOC_STORAGE_SECRET_KEY: z.string().optional(),
  // Artifact store (BR-52): backend override ('s3' | 'local-fs'); auto-selects S3 when a
  // DOC_STORAGE_BUCKET is configured, else local-FS. ARTIFACT_FS_ROOT is the local-FS root.
  ARTIFACT_STORE_BACKEND: z.string().optional(),
  ARTIFACT_FS_ROOT: z.string().optional(),
  SCW_DEFAULT_ORGANIZATION_ID: z.string().optional(),
  SCW_DEFAULT_PROJECT_ID: z.string().optional(),
  SCW_NAMESPACE_ID: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  CONNECTOR_ACCOUNTS_MAX_PER_PROVIDER: z.coerce.number().default(5),
  // BR-39e Lot 1 — social LOGIN federation (RP to Google). DISTINCT from GOOGLE_CLIENT_ID/SECRET
  // above (those drive Google Drive OAuth / Picker). When client id+secret are absent the
  // federation provider is feature-OFF (the route answers "provider not configured"). The redirect
  // URI defaults to `<issuer>/api/v1/auth/federation/google/callback` when unset; register that exact
  // URL in the Google console (prod: https://auth.sent-tech.ca/api/v1/auth/federation/google/callback).
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
  GOOGLE_OAUTH_REDIRECT_URI: z.string().optional(),
  // BR-39e Lot 2 — social LOGIN federation (RP to GitHub, OAuth2 only). When client id+secret are
  // absent the federation provider is feature-OFF (the route answers "provider not configured"). The
  // redirect URI defaults to `<issuer>/api/v1/auth/federation/github/callback` when unset; register
  // that exact URL as the GitHub OAuth App callback (prod:
  // https://auth.sent-tech.ca/api/v1/auth/federation/github/callback).
  GITHUB_OAUTH_CLIENT_ID: z.string().optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().optional(),
  GITHUB_OAUTH_REDIRECT_URI: z.string().optional(),
  // BR-39e Lot 4 — Sign in with Apple. The client id is the Services ID; the team/key ids and .p8
  // PEM are required to mint short-lived ES256 client secrets. Missing credentials keep Apple OFF.
  // The redirect defaults to `<issuer>/api/v1/auth/federation/apple/callback` when unset.
  APPLE_OAUTH_CLIENT_ID: z.string().optional(),
  APPLE_TEAM_ID: z.string().optional(),
  APPLE_KEY_ID: z.string().optional(),
  APPLE_PRIVATE_KEY: z.string().optional(),
  APPLE_OAUTH_REDIRECT_URI: z.string().optional(),
  // BR-39e Lot 5 — Facebook social federation. Missing credentials keep the provider feature-OFF.
  // The redirect URI defaults to `<issuer>/api/v1/auth/federation/facebook/callback` when unset.
  FACEBOOK_OAUTH_CLIENT_ID: z.string().optional(),
  FACEBOOK_OAUTH_CLIENT_SECRET: z.string().optional(),
  FACEBOOK_OAUTH_REDIRECT_URI: z.string().optional(),
  // BR-39e Lot 3 — social LOGIN federation (RP to Microsoft Entra ID). Client credentials absent
  // means feature-OFF. The redirect URI defaults to
  // `<issuer>/api/v1/auth/federation/microsoft/callback`; the tenant endpoint accepts
  // common/organizations/consumers/a concrete tenant id.
  MICROSOFT_OAUTH_CLIENT_ID: z.string().optional(),
  MICROSOFT_OAUTH_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_OAUTH_REDIRECT_URI: z.string().optional(),
  MICROSOFT_OAUTH_TENANT: z.string().default('common'),
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  AUTH_CALLBACK_BASE_URL: z.string().optional(),
  CORS_ALLOWED_ORIGINS: z
    .string()
    .default(
      'http://localhost:5173,http://127.0.0.1:5173,http://ui:5173,https://sentropic.sent-tech.ca,https://auth.sent-tech.ca,https://design-system.sent-tech.ca'
    ),
  CHROME_EXTENSION_DOWNLOAD_URL: z.string().optional(),
  CHROME_EXTENSION_VERSION: z.string().optional(),
  CHROME_EXTENSION_SOURCE: z.string().optional(),
  VSCODE_EXTENSION_DOWNLOAD_URL: z.string().optional(),
  VSCODE_EXTENSION_VERSION: z.string().optional(),
  VSCODE_EXTENSION_SOURCE: z.string().optional(),
  COWORK_DESKTOP_DOWNLOAD_URL: z.string().optional(),
  COWORK_DESKTOP_VERSION: z.string().optional(),
  COWORK_DESKTOP_SOURCE: z.string().optional(),
  // Prerelease channel (admin-selectable): the branch-built unsigned exe served
  // for UAT, distinct from the official RELEASE url above.
  COWORK_DESKTOP_PRERELEASE_URL: z.string().optional(),
  COWORK_DESKTOP_PRERELEASE_VERSION: z.string().optional(),
  // ---------------------------------------------------------------------------
  // Outbound email — Scaleway Transactional Email (TEM) HTTP API.
  // SMTP egress is blocked at the Kapsule platform level (BR37b-FL1), so mail
  // is sent via the TEM HTTP API. In dev/test the api targets the local
  // scw-tem-mock service which forwards to maildev over SMTP.
  // ---------------------------------------------------------------------------
  SCW_TEM_API_BASE_URL: z.string().default('https://api.scaleway.com'),
  SCW_TEM_REGION: z.string().default('fr-par'),
  SCW_TEM_PROJECT_ID: z.string().optional(),
  SCW_TEM_SECRET_KEY: z.string(),
  SCW_TEM_FROM_EMAIL: z.string().default('no-reply@sent-tech.ca'),
  SCW_TEM_FROM_NAME: z.string().default('Sentropic'),
  // Ops job-failure alerts (notify L1): platform declaration of product
  // target -> owning account ids, as JSON. Unset/empty means every target
  // resolves empty and the sweep raises a configuration alert. Never emails:
  // ids are validated live against the identity store and emails are read
  // from account records.
  OPS_JOB_FAILURE_TARGETS_JSON: z.string().optional(),
  // Ops ingestion client binding (notify L1): service-client id ->
  // ingestible targets and sources, as JSON (ex. {"svc-k8s-watcher":{"targets":["*"],"sources":["k8s"]}}).
  // Array shape ["target"] means any source (legacy). Unset = deny every
  // ingestion (fail-closed).
  OPS_JOB_FAILURE_INGEST_CLIENTS_JSON: z.string().optional(),
  // Ops product pull (notify L1, optional): product target -> recipientsUrl
  // answering `GET ?target=<productKey>` with `{v:1,target,asOf,admins}`.
  // Targets without a URL resolve through OPS_JOB_FAILURE_TARGETS_JSON.
  OPS_JOB_FAILURE_RECIPIENTS_URLS_JSON: z.string().optional(),
  // Service-client bearer the platform presents to product recipientsUrls.
  // Operator-provisioned, rotated with the product's service client.
  OPS_JOB_FAILURE_RECIPIENTS_BEARER: z.string().optional(),
  // Autostart of the ops notification sweep; 'false' disables it (tests).
  OPS_NOTIFY_SWEEP_AUTOSTART: z.string().optional(),
  // WebAuthn Configuration
  WEBAUTHN_RP_ID: z.string().optional(),
  WEBAUTHN_RP_NAME: z.string().optional(),
  WEBAUTHN_ORIGIN: z.string().optional(),
  WEBAUTHN_TIMEOUT_REGISTRATION: z.string().optional(),
  WEBAUTHN_TIMEOUT_AUTHENTICATION: z.string().optional(),
  WEBAUTHN_ATTESTATION: z.enum(['none', 'indirect', 'direct']).optional(),
  // 'disabled' refuses passkey registration ceremonies (preprod IdP: parent RP ID shared with prod).
  WEBAUTHN_REGISTRATION: z.enum(['enabled', 'disabled']).optional(),
  // JWT Configuration
  JWT_SECRET: z.string().optional(),
  SECRET_ENCRYPTION_KEY: z.string().optional(),
  // OAuth2 / OIDC IdP Configuration
  OAUTH_SIGNING_KEK: z.string().optional(),
  OAUTH_ISSUER_URL: z.string().optional(),
  OAUTH_ACCESS_TOKEN_TTL_SEC: z.coerce.number().default(3600),
  OAUTH_REFRESH_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(1296000),
  OAUTH_ID_TOKEN_TTL_SEC: z.coerce.number().default(3600),
  OAUTH_AUTHORIZATION_CODE_TTL_SEC: z.coerce.number().default(60),
  OAUTH_DPOP_IAT_SKEW_SEC: z.coerce.number().default(60),
  // Service-to-service (client_credentials) — stateless tokens (BR39d-D5)
  OAUTH_SERVICE_ACCESS_TOKEN_TTL_SEC: z.coerce.number().default(900),
  OAUTH_SERVICE_RESOURCE_URI: z.string().optional(),
  // Expected `iss` of the S2S tokens the github-app broker and artifact builder guards accept. Where a
  // standalone IdP mints them on its own host, that IdP is the issuer, not this api. Absent => this
  // api's own resolved OAuth issuer (the co-located dev/test shape).
  OAUTH_SERVICE_ISSUER_URL: z.string().optional(),
  // MCP resource server (BR-39l Lot 3) — activation-by-consumption of @sentropic/mcp-auth.
  // Default OFF: only the RFC 9728 PRM well-known + a sample guarded /api/v1/mcp/* surface
  // are mounted when explicitly enabled. MCP_RESOURCE_URI overrides the resource/audience
  // (defaults to the OAuth issuer URL).
  MCP_RESOURCE_SERVER_ENABLED: z.string().optional(),
  MCP_RESOURCE_URI: z.string().optional(),
  // The authorization server this resource server trusts: it is BOTH advertised in the RFC 9728
  // PRM (so a client can discover where to authenticate) AND the expected `iss` of every access
  // token (mcp-auth core.ts:158). It is NOT always this api: where a standalone IdP is deployed on
  // its own host, that IdP is the AS, and only it serves the RFC 8414 metadata a client must fetch.
  // Absent ⇒ falls back to this api's own resolved OAuth issuer (the co-located dev/test shape).
  MCP_AUTHORIZATION_SERVER_URL: z.string().optional(),
  CLUSTER_MESH_ED25519_PUBLIC_KEYS_JSON: z.string().optional(),
  CLUSTER_MESH_EVIDENCE_AUDIENCE: z.string().optional(),
  CLUSTER_MESH_LEGACY_AUDIENCES: z.string().optional(),
  // Non-production A1 qualification only. Production rejects shared-secret evidence.
  CLUSTER_MESH_A1_QUALIFICATION: z.enum(['0', '1']).optional(),
  // A-LIVE W1 / SG0-app host composition (plan lot M2-S, G0 v3 §2.7).
  // GITHUB_APP_PUBLIC_BASE_URL is the https origin the owner gesture and the
  // GitHub callbacks live on (origin only, no path); an https origin is also
  // enforced fail-closed by the host resolver. TARGETS_JSON and
  // BROKER_BINDINGS_JSON are deploy-time host registry data — no tuple,
  // client secret or scope is committed; the frozen registry lives in code.
  GITHUB_APP_PUBLIC_BASE_URL: z.string().optional(),
  GITHUB_APP_TARGETS_JSON: z.string().optional(),
  GITHUB_APP_BROKER_BINDINGS_JSON: z.string().optional(),
  // A-LIVE W7 builder mount: [{clientId, hostId, storageScopeId}] mapping an
  // `artifacts:builder` service client to its content host. Absent or invalid
  // binds nothing (default deny). Deploy-time host registry data, no secret.
  ARTIFACT_BUILDER_HOST_BINDINGS_JSON: z.string().optional(),
  // Platform invitation product bindings (r5 N10): [{clientId, entryUrl}] mapping
  // an `invitations:issue` service client to its entry address. Absent or
  // invalid binds nothing (default deny). Deploy-time data, no secret.
  INVITE_PRODUCT_BINDINGS_JSON: z.string().optional(),
  // Dev/test self-S2S dogfood client (BR39d-D10)
  OAUTH_SELF_SERVICE_CLIENT_ID: z.string().optional(),
  OAUTH_SELF_SERVICE_CLIENT_SECRET: z.string().optional(),
  // Admin Configuration
  ADMIN_EMAIL: z.string().email().optional(),
  // Test Configuration
  DISABLE_RATE_LIMIT: z.string().optional(),
  // PREFERRED: comma-separated CIDRs of the reverse proxies WE operate (Traefik
  // pods, ingress LB, the ui/nginx pod). When set, `X-Forwarded-For` is walked from
  // the right skipping trusted entries — robust to a proxy that does not append, or
  // appends several. Leave unset only if the CIDRs are genuinely unknown.
  TRUSTED_PROXY_CIDRS: z.string().optional(),
  // FALLBACK when TRUSTED_PROXY_CIDRS is unset: number of reverse proxies WE operate
  // in front of this app. Only the rightmost `TRUSTED_PROXY_HOPS` entries of
  // `X-Forwarded-For` come from our own infrastructure. MUST match the deployed
  // topology and differs per host (product API is behind Traefik + ui/nginx; the
  // standalone IdP is behind Traefik only) — so pin it explicitly per overlay
  // rather than relying on this default. Too HIGH reads attacker-supplied data;
  // too LOW collapses every client into one bucket (self-inflicted login DoS).
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
  HTTP_LOG: z.string().default('true'),

  // Chat tracing (debug / audit)
  // Store OpenAI payloads + tool calls for troubleshooting loops.
  CHAT_TRACE_ENABLED: z.string().optional(),
  CHAT_TRACE_RETENTION_DAYS: z.coerce.number().optional(),

  // Queue reaper (WI-1) — stranded-processing recovery.
  // QUEUE_REAPER_STALE_MINUTES: jobs in 'processing' older than this are reaped.
  // QUEUE_MAX_REDELIVERIES: maximum reap-requeue cycles before a job is marked failed.
  QUEUE_REAPER_STALE_MINUTES: z.coerce.number().optional(),
  QUEUE_MAX_REDELIVERIES: z.coerce.number().optional(),

  // Stream events retention (WI-2) — chat_stream_events purge.
  // STREAM_RETENTION_DAYS: events older than this are deleted in batches.
  STREAM_RETENTION_DAYS: z.coerce.number().optional(),
});

export type AppEnv = z.infer<typeof envSchema>;

type ProductionRuntimeEnvironment = Readonly<{
  NODE_ENV?: string;
  DISABLE_RATE_LIMIT?: string;
  ADMIN_EMAIL?: string;
}>;

export const env: AppEnv = (() => {
  const parsed = envSchema.parse(process.env);
  // TEM project id falls back to the shared Scaleway default project when unset.
  if (!parsed.SCW_TEM_PROJECT_ID && parsed.SCW_DEFAULT_PROJECT_ID) {
    parsed.SCW_TEM_PROJECT_ID = parsed.SCW_DEFAULT_PROJECT_ID;
  }
  // Tests execute a lot of auth requests quickly; default to disabling auth rate limiting in test env
  // unless explicitly overridden.
  if (parsed.NODE_ENV === 'test' && !parsed.DISABLE_RATE_LIMIT) {
    return { ...parsed, DISABLE_RATE_LIMIT: 'true' };
  }
  // Defaults for chat tracing
  if (!parsed.CHAT_TRACE_RETENTION_DAYS) {
    return { ...parsed, CHAT_TRACE_RETENTION_DAYS: 7 };
  }
  return parsed;
})();

export const isE2eProductionImageRuntime = (value: ProductionRuntimeEnvironment = env): boolean =>
  value.NODE_ENV === 'production' &&
  value.DISABLE_RATE_LIMIT === 'true' &&
  value.ADMIN_EMAIL === 'e2e-admin@example.com';

export const requiresOAuthProductionSecrets = (value: ProductionRuntimeEnvironment = env): boolean =>
  value.NODE_ENV === 'production' && !isE2eProductionImageRuntime(value);
