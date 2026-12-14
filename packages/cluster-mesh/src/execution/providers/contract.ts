/** Closed set of provider adapter identifiers (R5 E10a-h/v); independent leaves, no fallback. */
export const EXECUTION_PROVIDER_IDS = ['codex', 'claude', 'gemini-api', 'vertex', 'agy', 'deepseek', 'muse-ember', 'hydrogen', 'own-runtime'] as const;
export type ExecutionProviderId = (typeof EXECUTION_PROVIDER_IDS)[number];

export const EXECUTION_PROVIDER_OPERATIONS = ['launch', 'status', 'cancel'] as const;
export type ExecutionProviderOperation = (typeof EXECUTION_PROVIDER_OPERATIONS)[number];

export const EXECUTION_PROVIDER_REFUSAL_CODES = [
  'invalid_request', 'unknown_provider', 'missing_model', 'unsupported_model', 'missing_credential_handle',
  'credential_value_forbidden', 'unsupported_operation', 'fallback_forbidden', 'reauth_required',
  'unsupported_identity', 'budget_exhausted', 'provider_unavailable',
] as const;
export type ExecutionProviderRefusalCode = (typeof EXECUTION_PROVIDER_REFUSAL_CODES)[number];

export interface ExecutionProviderRefusalV1 { readonly code: ExecutionProviderRefusalCode; readonly message: string; readonly provider?: string; }
export type ExecutionProviderOutcomeV1<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ExecutionProviderRefusalV1 };

export interface ExecutionProviderRequestV1 {
  readonly provider: ExecutionProviderId;
  readonly model: string;
  /** Opaque credential reference; never a secret, token, or API key value. */
  readonly credentialHandle: string;
  readonly operation: ExecutionProviderOperation;
  readonly sessionId?: string;
  readonly workspaceId?: string;
}
export interface ExecutionProviderMeteringRecordV1 {
  readonly provider: ExecutionProviderId;
  readonly model: string;
  readonly operation: ExecutionProviderOperation;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly recordedAt: string;
}
export interface ExecutionProviderResultV1 {
  readonly provider: ExecutionProviderId;
  readonly runId: string;
  readonly state: 'running' | 'completed' | 'cancelled' | 'failed';
  readonly metering?: ExecutionProviderMeteringRecordV1;
}
export interface ExecutionProviderAdapterV1 {
  readonly provider: ExecutionProviderId;
  readonly supportedOperations: readonly ExecutionProviderOperation[];
  launch(request: ExecutionProviderRequestV1): Promise<ExecutionProviderOutcomeV1<ExecutionProviderResultV1>>;
  status(request: ExecutionProviderRequestV1): Promise<ExecutionProviderOutcomeV1<ExecutionProviderResultV1>>;
  cancel(request: ExecutionProviderRequestV1): Promise<ExecutionProviderOutcomeV1<ExecutionProviderResultV1>>;
}
export interface ExecutionProviderValidationOptions { readonly provider?: ExecutionProviderId; readonly supportedOperations?: readonly ExecutionProviderOperation[]; }

const FALLBACK_KEYS = ['fallback', 'fallbackProvider', 'fallbackProviders'] as const;
const SECRET_KEYS = ['credential', 'credentials', 'secret', 'token', 'accessToken', 'apiKey', 'password', 'authorization', 'privateKey'] as const;
const SECRET_VALUE = /^(?:Bearer\s|Basic\s|sk-|AIza|gh[pos]_|github_pat_|AKIA|xox[bp]-|-----BEGIN|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)|\s|=/u;
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v === v.trim();
const refuse = (code: ExecutionProviderRefusalCode, message: string, provider?: string): ExecutionProviderOutcomeV1<never> =>
  ({ ok: false, error: provider !== undefined ? { code, message, provider } : { code, message } });

/** Validate a provider request against the provider-neutral contract; never falls back implicitly. */
export function validateExecutionProviderRequest(
  input: unknown,
  options: ExecutionProviderValidationOptions = {},
): ExecutionProviderOutcomeV1<ExecutionProviderRequestV1> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return refuse('invalid_request', 'provider request must be an object');
  const r = input as Record<string, unknown>;
  if (FALLBACK_KEYS.some((k) => Object.hasOwn(r, k) && r[k] !== undefined)) return refuse('fallback_forbidden', 'provider fallback is forbidden');
  const provider = r.provider;
  if (typeof provider !== 'string' || !(EXECUTION_PROVIDER_IDS as readonly string[]).includes(provider) || (options.provider !== undefined && provider !== options.provider)) {
    return refuse('unknown_provider', 'unknown or mismatched execution provider', typeof provider === 'string' ? provider : undefined);
  }
  const op = r.operation;
  if (typeof op !== 'string' || !(EXECUTION_PROVIDER_OPERATIONS as readonly string[]).includes(op) || (options.supportedOperations !== undefined && !options.supportedOperations.includes(op as ExecutionProviderOperation))) {
    return refuse('unsupported_operation', `unsupported provider operation: ${String(op)}`, provider);
  }
  if (!isText(r.model)) return refuse('missing_model', 'model is required', provider);
  if (SECRET_KEYS.some((k) => Object.hasOwn(r, k) && r[k] !== undefined)) return refuse('credential_value_forbidden', 'raw credential values are forbidden; pass credentialHandle', provider);
  const handle = r.credentialHandle;
  if (handle === undefined || handle === null || (typeof handle === 'string' && handle.trim().length === 0)) return refuse('missing_credential_handle', 'credentialHandle is required', provider);
  if (typeof handle !== 'string' || SECRET_VALUE.test(handle)) return refuse('credential_value_forbidden', 'credentialHandle must be an opaque handle, not a secret value', provider);
  if ((r.sessionId !== undefined && !isText(r.sessionId)) || (r.workspaceId !== undefined && !isText(r.workspaceId)) || (!isText(r.sessionId) && !isText(r.workspaceId))) {
    return refuse('invalid_request', 'sessionId or workspaceId reference is required', provider);
  }
  return { ok: true, value: { provider: provider as ExecutionProviderId, model: r.model, credentialHandle: handle, operation: op as ExecutionProviderOperation, ...(isText(r.sessionId) ? { sessionId: r.sessionId } : {}), ...(isText(r.workspaceId) ? { workspaceId: r.workspaceId } : {}) } };
}
