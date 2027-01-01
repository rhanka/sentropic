// @sentropic/llm-mesh/enrollment/contracts.ts

// Session returned to h2a — h2a opens browser or displays userCode
export type EnrollmentSession =
  | { kind: 'authorization-url'; enrollmentId: string; url: string; expiresAt: string }
  | {
      kind: 'device-code';
      enrollmentId: string;
      verificationUrl: string;
      userCode: string;
      pollIntervalMs: number;
      expiresAt: string;
    }
  // File import (muse CLI auth file): no browser or device round-trip;
  // completion reads the local CLI store via complete().
  | {
      kind: 'local-import';
      enrollmentId: string;
      source: string;
      expiresAt: string;
    };

// State persisted server-side / sentropic-side — NOT exported via facade to h2a
export interface EnrollmentState {
  enrollmentId: string;
  providerId: 'cloud-code' | 'codex' | 'claude-code' | 'muse' | 'mistral-vibe';
  ownerScope: string;
  pkceVerifier: string;
  pkceState: string;
  redirectUri: string;
  configVersion: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
  cancelledAt?: string;
  configRef?: string;
}

export interface StartEnrollmentInput {
  configRef: string;
  mode: 'cli' | 'portal';
  redirectUri: string;
  ownerScope: string;
}

// CompleteEnrollmentInput: internal sentropic use only
export interface CompleteEnrollmentInput {
  enrollmentId: string;
  code: string;
  // OAuth callback `state`. Cloud Code requires it for non-loopback
  // (portal / pasted-callback) completion and verifies it whenever given.
  state?: string;
}

export interface PreparedCredential {
  accountId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: string;
  authClientConfigVersion: string;
  accountEmail?: string;
  /**
   * Device-flow grant token (Meta `dca_token`) used to mint the serving key.
   * Sealed secret: persisted only in the credential envelope, never in public
   * records, logs, or receipts. Present for muse-code device seats; absent
   * for CLI imports and direct keys.
   */
  museDeviceAccessToken?: string;
}

// RefreshInput: internal LocalAccountTransportService use only
export interface RefreshInput {
  accountId: string;
  refreshToken?: string;
  credentialVersion: string;
  museDeviceAccessToken?: string;
}

export interface ResolvedProviderMetadata {
  cloudaicompanionProject?: string;
  cloudCodeUserAgentVersion?: string;
  [key: string]: unknown;
}

export interface AccountPublic {
  accountId: string;
  accountLabel?: string;
  providerId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}

export interface CredentialEnvelope {
  accountId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: string;
  authClientConfigVersion: string;
  museDeviceAccessToken?: string;
}

export interface CompletedEnrollment {
  accountId: string;
  label: string;
  ownerScope: string;
  credential?: PreparedCredential;
  metadata?: ResolvedProviderMetadata;
}

export interface EnrollmentCompletion {
  accountId: string;
  label: string;
  cloudCodeTier?: string;
  warning?: {
    code: 'cloud-code-free-tier';
    message: string;
  };
}

export interface EnrollmentProvider {
  start(input: StartEnrollmentInput): Promise<EnrollmentSession>;
  complete(input: CompleteEnrollmentInput): Promise<PreparedCredential>;
  // Direct-key import: enroll a raw API key with no session
  // round-trip. Optional like waitForCallback/pollForCompletion below.
  importDirectApiKey?(apiKey: string, ownerScope?: string): Promise<PreparedCredential>;
  resolve(credential: PreparedCredential): Promise<ResolvedProviderMetadata>;
  refresh(input: RefreshInput): Promise<PreparedCredential>;
  waitForCallback?(enrollmentId: string): Promise<CompletedEnrollment>;
  pollForCompletion?(enrollmentId: string, maxAttempts?: number): Promise<CompletedEnrollment>;
  cancel?(enrollmentId: string): Promise<void>;
}
