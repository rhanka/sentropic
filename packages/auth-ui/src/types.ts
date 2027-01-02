export type AuthUiErrorCode =
  | 'invalid_input'
  | 'transport_error'
  | 'email_code_invalid'
  | 'magic_link_invalid'
  | 'passkey_cancelled'
  | 'passkey_already_registered'
  | 'passkey_no_matching_authenticator'
  | 'passkey_not_supported'
  | 'passkey_registration_failed'
  | 'passkey_authentication_failed'
  | 'credential_not_found'
  | 'rate_limited'
  | 'unknown';

export interface AuthUiError extends Error {
  readonly name: 'AuthUiError';
  readonly code: AuthUiErrorCode;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly cause?: unknown;
}

export type AuthUiResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: AuthUiError };

export interface AuthUiUser {
  id: string;
  email: string;
  displayName?: string | null;
  role?: string | null;
}

export interface AuthUiSession {
  user: AuthUiUser;
  sessionToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  continueUrl?: string | null;
  continuationExpired?: boolean;
}

export interface AuthUiCredential {
  id: string;
  credentialId: string;
  deviceName: string;
  uv: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface AuthUiNavigation {
  navigate(to: string): void | Promise<void>;
  buildLoginHref?(returnUrl?: string): string;
  buildRegisterHref?(returnUrl?: string): string;
  buildDevicesHref?(): string;
}

export interface AuthUiSessionCallbacks {
  onSession?(session: AuthUiSession): void | Promise<void>;
  onLogout?(): void | Promise<void>;
  onError?(error: AuthUiError): void | Promise<void>;
}

export interface AuthUiBranding {
  productName?: string;
  logoUrl?: string;
  logoAlt?: string;
  primaryColor?: string;
  accentColor?: string;
}

export interface AuthUiLabels {
  loading: string;
  save: string;
  cancel: string;
  emailPlaceholder: string;
  webauthnRegisterNotice: string;
  verifyInProgress: string;
  redirectingDashboard: string;
  registerDeviceNow: string;
  loginTitle: string;
  loginSupportedHint: string;
  loginUnavailable: string;
  loginUnsupportedBrowser: string;
  loginButton: string;
  loginButtonLoading: string;
  loginLostDevice: string;
  loginLostDeviceTitle: string;
  loginNoAccount: string;
  loginNoAccountPrompt?: string;
  loginRegisterNewDevice: string;
  loginBackToLogin: string;
  registerTitle: string;
  registerSubtitle: string;
  registerUnsupportedBrowserTitle: string;
  registerUnsupportedBrowser: string;
  registerEmailLabel: string;
  registerGetCode: string;
  registerSendingCode: string;
  registerAlreadyHaveAccount: string;
  registerAlreadyHaveAccountPrompt?: string;
  registerCodeLabel: string;
  registerCodeDigitLabel?: string;
  registerCodeHelp: string;
  registerVerifyCode: string;
  registerVerifyingCode: string;
  registerChangeEmail: string;
  registerChangeEmailShort?: string;
  registerCodeVerifiedTitle: string;
  registerPasskeyButton: string;
  registerRegistering: string;
  registerSuccessTitle: string;
  registerSuccessCodeSent: string;
  registerSuccessRedirecting: string;
  registerErrorInvalidEmail: string;
  registerErrorSendCode: string;
  registerErrorRateLimited: string;
  registerErrorRateLimitedHours: string;
  registerErrorRateLimitedNoWait: string;
  registerErrorCodeExpired: string;
  magicLinkTitle: string;
  magicLinkVerifying: string;
  magicLinkSuccess: string;
  magicLinkSuccessTitle: string;
  magicLinkErrorTitle: string;
  magicLinkBackToLogin: string;
  magicLinkErrorMissingToken: string;
  magicLinkErrorVerifyFailed: string;
  magicLinkLoginTitle: string;
  magicLinkLoginSubtitle: string;
  magicLinkSendButton: string;
  magicLinkSending: string;
  magicLinkSentTitle: string;
  magicLinkSentMessage: string;
  magicLinkSendFailed: string;
  magicLinkChangeEmail: string;
  magicLinkConfirmTitle: string;
  magicLinkConfirmDescription: string;
  magicLinkConfirmButton: string;
  devicesTitle: string;
  devicesSubtitle: string;
  devicesEmpty: string;
  devicesRegister: string;
  devicesRegisterShort?: string;
  devicesAddNew: string;
  devicesAddNewShort?: string;
  devicesRename: string;
  devicesRevoke: string;
  devicesUvEnabled: string;
  devicesAddedOn: string;
  devicesLastUsed: string;
  devicesConfirmRevoke: string;
  devicesErrorLoad: string;
  devicesErrorUpdate: string;
  devicesErrorRevoke: string;
  devicePairTitle: string;
  devicePairSubtitle: string;
  devicePairCodeLabel: string;
  devicePairCodePlaceholder: string;
  devicePairDeviceNameLabel: string;
  devicePairDeviceNamePlaceholder: string;
  devicePairConfirm: string;
  devicePairConfirmShort?: string;
  devicePairConfirming: string;
  devicePairSuccess: string;
  devicePairBack: string;
  devicePairBackShort?: string;
  devicePairErrorCodeRequired: string;
  devicePairErrorNotFound: string;
  devicePairErrorGeneric: string;
  passkeyNotSupported: string;
  passkeyCancelled: string;
  passkeyAlreadyRegistered: string;
  passkeyNoMatchingAuthenticator: string;
  passkeyAuthenticatorNotSupported: string;
  passkeyRegistrationCancelled: string;
  passkeyAuthenticationCancelled: string;
  // BR-39e Lot 6 (D17) — social/enterprise federation.
  federationDividerLabel: string;
  federationContinueWith: string;
  federationVerifyTitle: string;
  federationVerifySubtitle: string;
  federationVerifyMissing: string;
  identitiesTitle: string;
  identitiesSubtitle: string;
  identitiesEmpty: string;
  identitiesLinkedOn: string;
  identitiesUnlink: string;
  identitiesUnlinkLastFactor: string;
  identitiesConfirmUnlink: string;
  identitiesErrorUnlink: string;
  identitiesLinkAnother: string;
  identitiesLinkAnotherShort?: string;
  identitiesLinkButton: string;
}
