export {
  AuthFileConcurrentWriteError,
  DamagedAuthFileError,
  assertServerBound,
  authFilePath,
  federationKey,
  isExpired,
  normalizeEndpointKey,
  readAuth,
  removeAuth,
  resolveFederationScope,
  serverKey,
  updateAuth,
  writeAuth,
} from '../enrolment-client/auth-token.js';
export type {
  AuthTarget,
  SentropicAuthToken,
  SentropicFederationScope,
} from '../enrolment-client/auth-token.js';

export {
  buildAuthorizeRequest,
  pkceChallengeS256,
  pkceS256,
  randomState,
  verifyCallbackState,
} from '../enrolment-client/enroll-flow.js';

export {
  SENTROPIC_ENVIRONMENTS,
  SENTROPIC_ENV_VARS,
  assertDeclaredResourceServer,
  assertFederationName,
  assertSafeEndpoint,
  configAuthScope,
  isFederationName,
  isLoopbackHostname,
  parseSentropicUserConfig,
  qualificationPublishConfig,
  readSentropicUserConfig,
  requireClientId,
  resolveAllPublishConfigs,
  resolvePublishConfig,
} from '../enrolment-client/publish-config.js';
export type {
  ResolvePublishConfigOptions,
  SentropicFederationDeclaration,
  SentropicPublishConfig,
  SentropicUserConfig,
} from '../enrolment-client/publish-config.js';

export {
  SentropicLoginRequiredError,
  SentropicPublishError,
  SentropicWorkspaceAccessError,
  publicErrorMessage,
  safeErrorCode,
} from '../enrolment-client/publish-errors.js';
export type { SentropicPublishErrorCode } from '../enrolment-client/publish-errors.js';

export { REFRESH_LOCK_BUSY, REFRESH_LOCK_WAIT_MS, withRefreshLock } from '../enrolment-client/refresh-lock.js';
