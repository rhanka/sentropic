import type {
  AccountTransportAcquireInput,
  AccountTransportAcquisition,
} from '../account-transports.js';
import type { AccountTransportProviderId } from '../auth.js';
import type {
  AccountPublic,
  EnrollmentCompletion,
  EnrollmentProvider,
  EnrollmentSession,
  StartEnrollmentInput,
} from '../enrollment/contracts.js';
import type { SeatBundleV1 } from '../enrollment/seat-bundle.js';
import type { SeatOnboardingV1 } from '../enrollment/seat-onboarding.js';
import { ClaudeCodeEnrollmentProvider } from '../enrollment/claude-code.js';
import { CloudCodeEnrollmentProvider } from '../enrollment/cloud-code.js';
import { CodexEnrollmentProvider } from '../enrollment/codex.js';
import { MuseEnrollmentProvider } from '../enrollment/muse.js';
import { MuseCodeEnrollmentProvider } from '../enrollment/muse-code.js';
import { MistralKeyEnrollmentProvider } from '../enrollment/mistral-key.js';
import { MistralVibeEnrollmentProvider } from '../enrollment/mistral-vibe.js';
import { EncryptedFileKeyring } from '../node/keyring/encrypted-file-keyring.js';
import { InMemoryKeyring } from '../node/keyring/in-memory-keyring.js';
import { CloudCodeProviderAdapter } from '../transport/cloud-code-transport.js';
import { LocalAccountTransportService } from './local-account-transport-service.js';
import type { LlmMesh } from '../mesh.js';
import {
  InMemoryRoutePlanner, type InMemoryRoutePlannerOptions,
} from '../route-planner.js';
import type { RoutePlanner } from '../routing-contracts.js';
import type {
  CustodianRefreshPolicy,
  CustodianRefreshReport,
} from './custodian-refresh.js';
import type { ReauthAlertSink } from './reauth-alert.js';
import type { LocalAccountTransportServiceOptions } from './local-account-transport-service.js';

export type {
  CustodianAccountAction,
  CustodianAccountReport,
  CustodianRefreshPolicy,
  CustodianRefreshReport,
} from './custodian-refresh.js';
export type {
  ReauthAlertEvent,
  ReauthAlertReason,
  ReauthAlertSink,
} from './reauth-alert.js';
export type { LocalAccountTransportServiceOptions } from './local-account-transport-service.js';

export interface ProviderRequest {
  modelId: string;
  contents: unknown[];
  generationConfig?: unknown;
  systemInstruction?: unknown;
  tools?: unknown[];
  toolConfig?: unknown;
  diagnostics?: readonly {
    code: string;
    message: string;
    metadata?: Record<string, unknown>;
  }[];
}

export type ProviderEvent =
  | { kind: 'content'; delta: string }
  | { kind: 'reasoning'; delta: string }
  | {
      kind: 'tool-call'; id: string; name: string; arguments: unknown;
      metadata?: Record<string, unknown>;
    }
  | {
      kind: 'diagnostic'; code: string; message: string;
      metadata?: Record<string, unknown>;
    }
  | { kind: 'done'; usage: unknown; finishReason?: string }
  | {
      kind: 'error'; code: string; message: string;
      statusCode?: number; retryAfterMs?: number;
    };

export interface ProviderAdapter {
  execute(
    acquisition: AccountTransportAcquisition,
    request: ProviderRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent>;
}

export interface KeyringCasGuard {
  key: string;
  expected: string | null;
}

export interface KeyringCasUpdate extends KeyringCasGuard {
  secret: string;
}

export interface KeyringAdapter {
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, secret: string): Promise<void>;
  setSecretIfAbsent?(key: string, secret: string): Promise<boolean>;
  compareAndSetSecret?(
    key: string,
    expected: string | null,
    secret: string,
  ): Promise<boolean>;
  compareAndSetSecrets?(
    updates: readonly KeyringCasUpdate[],
    guards?: readonly KeyringCasGuard[],
  ): Promise<boolean>;
  deleteSecret(key: string): Promise<void>;
}

export interface ConfigResolver {
  resolveConfig(configRef: string): Promise<Record<string, unknown>>;
}

export interface CustodianOptions {
  /** Injected clock (ms); defaults to Date.now. Tests pin it. */
  now?: () => number;
  /** Reauth alert sink (D4: conductor h2a + owner re-auth); never receives secrets. */
  reauthAlert?: ReauthAlertSink;
  /** Proactive refresh skew policy; defaults to 25 % TTL / 10 min floor. */
  refreshPolicy?: CustodianRefreshPolicy;
}

export interface FacadeOptions {
  configResolver: ConfigResolver;
  keyring?: KeyringAdapter;
  mode: 'cli' | 'portal';
  /** Explicit owner used only to bind pre-ownerScope local keyring records. */
  legacyAccountOwnerScopeRef?: string;
  /** Lot 1 custodian loop options (clock, reauth sink, skew policy). */
  custodian?: CustodianOptions;
}

export interface AccountOwnerInput {
  ownerScope: string;
}

export interface RemoveAccountResult {
  accountId: string;
  removed: true;
}

export interface LlmMeshAccountAdministration {
  listAccounts(input: AccountOwnerInput): Promise<readonly AccountPublic[]>;
  removeAccount(
    accountId: string,
    input: AccountOwnerInput,
  ): Promise<RemoveAccountResult>;

  // Lot 1 custodian controls (D1 cluster custody, D4 reauth alert): proactive
  // refresh cycle over mesh-managed accounts, secret-free report per account.
  // Custody controls live on the administration surface, not the runtime
  // facade: holding an acquire/release handle must not allow stopping the
  // loop or reading the multi-owner report. The host runs exactly one loop
  // per owner scope (no distributed lock here) and observes failures
  // through onError.
  runCustodianRefreshCycle(): Promise<CustodianRefreshReport>;
  startCustodianLoop(
    intervalMs: number,
    onReport?: (report: CustodianRefreshReport) => void,
    onError?: (error: unknown) => void,
  ): () => void;
  stopCustodianLoop(): void;
}

export interface LlmMeshFacade {
  /** Trusted in-process inputs only; keep codes and credential JSON out of agent tools. */
  completeClaudeEnrollment?(
    enrollmentId: string, code: string, ownerScopeRef: string,
  ): Promise<EnrollmentCompletion>;
  completeClaudeCredentialImport?(
    credentialJson: string, ownerScopeRef: string,
  ): Promise<EnrollmentCompletion>;
  // CLI enrollment
  enroll(
    providerId: AccountTransportProviderId,
    input: StartEnrollmentInput,
  ): Promise<EnrollmentSession>;
  waitForCallback(enrollmentId: string): Promise<EnrollmentCompletion>;
  pollForCompletion(enrollmentId: string): Promise<EnrollmentCompletion>;
  // Muse CLI import completion (BR75): the caller binds the enrolling owner.
  completeMuseImport(
    enrollmentId: string,
    code: string,
    ownerScopeRef: string,
  ): Promise<EnrollmentCompletion>;
  // Muse direct-key import (BR75): raw MUSE_API_KEY as a pay-as-you-go
  // account; the caller binds the enrolling owner.
  importDirectApiKey(provider: 'mistral-key', apiKey: string, ownerScopeRef: string, expiresAt?: string): Promise<EnrollmentCompletion>;
  completeMuseDirectImport(
    apiKey: string,
    ownerScopeRef: string,
  ): Promise<EnrollmentCompletion>;
  // Muse native device-flow completion (S5): Meta device grant + key mint;
  // the caller binds the enrolling owner.
  completeMuseDeviceImport(
    enrollmentId: string,
    ownerScopeRef: string,
    maxAttempts?: number,
  ): Promise<EnrollmentCompletion>;
  // L1 trusted seat-bundle entry: canonical registration of a custodian
  // consumer projection as an externally marked account. The optional
  // onboarding block (L5) is validated and bound before any registration.
  importSeatBundle(input: {
    bundle: unknown;
    ownerScope: string;
    onboarding?: unknown;
  }): Promise<{ accountId: string; seatRef: string; generation: number; idempotent: boolean }>;
  // L5 trusted seat export beside importSeatBundle: verbatim bundle + block
  // from the stored seat record; typed `seat-export-unavailable:<reason>`
  // refusals. Never returns refresh material or native files.
  exportSeatBundle(input: {
    accountId: string;
    ownerScope: string;
  }): Promise<{ bundle: SeatBundleV1; onboarding: SeatOnboardingV1 | null }>;
  cancel(enrollmentId: string): Promise<void>;

  // Runtime gateway (Q3A — acquire per request, 0 token in SessionEntry)
  acquire(input: AccountTransportAcquireInput): Promise<AccountTransportAcquisition>;
  release(acquisition: AccountTransportAcquisition): Promise<void>;

  // Provider adapter
  getAdapter(providerId: AccountTransportProviderId): ProviderAdapter;
  createRoutePlanner(
    runtime: Pick<LlmMesh, 'generate' | 'stream'>,
    options?: Omit<InMemoryRoutePlannerOptions, 'directory'>,
  ): RoutePlanner;
}

export interface LlmMeshAdministrativeFacade
  extends LlmMeshFacade, LlmMeshAccountAdministration {}

export function createLlmMeshFacade(options: FacadeOptions): LlmMeshAdministrativeFacade {
  if (!options) {
    throw new Error('LlmMeshFacade: options is required');
  }

  if (!options.configResolver) {
    throw new Error('configResolver is required');
  }

  const keyring =
    options.keyring ??
    (options.mode === 'cli' ? new EncryptedFileKeyring() : new InMemoryKeyring());
  const providers = new Map<string, EnrollmentProvider>([
    [
      'cloud-code',
      new CloudCodeEnrollmentProvider({ configResolver: options.configResolver }),
    ],
    ['codex', new CodexEnrollmentProvider({ configResolver: options.configResolver })],
    ['claude-code', new ClaudeCodeEnrollmentProvider({ configResolver: options.configResolver })],
    ['muse', new MuseEnrollmentProvider()],
    ['muse-code', new MuseCodeEnrollmentProvider()],
    ['mistral-key', new MistralKeyEnrollmentProvider()],
    ['mistral-vibe', new MistralVibeEnrollmentProvider()],
  ]);

  const serviceOptions: LocalAccountTransportServiceOptions = {
    ...(options.custodian?.now ? { now: options.custodian.now } : {}),
    ...(options.custodian?.reauthAlert ? { reauthAlert: options.custodian.reauthAlert } : {}),
    ...(options.custodian?.refreshPolicy ? { refreshPolicy: options.custodian.refreshPolicy } : {}),
  };
  const service = new LocalAccountTransportService(
    keyring,
    providers,
    options.configResolver,
    options.legacyAccountOwnerScopeRef,
    serviceOptions,
  );

  return {
    async completeClaudeEnrollment(enrollmentId, code, ownerScopeRef) {
      return service.completeClaudeEnrollment(enrollmentId, code, ownerScopeRef);
    },
    async completeClaudeCredentialImport(credentialJson, ownerScopeRef) {
      return service.completeClaudeCredentialImport(credentialJson, ownerScopeRef);
    },
    async enroll(providerId, input) {
      return service.enroll(providerId, input);
    },
    async waitForCallback(enrollmentId) {
      return service.waitForCallback(enrollmentId);
    },
    async pollForCompletion(enrollmentId) {
      return service.pollForCompletion(enrollmentId);
    },
    async completeMuseImport(enrollmentId, code, ownerScopeRef) {
      return service.completeMuseImport(enrollmentId, code, ownerScopeRef);
    },
    async importDirectApiKey(provider, apiKey, ownerScopeRef, expiresAt) {
      return service.importDirectApiKey(provider, apiKey, ownerScopeRef, expiresAt);
    },
    async completeMuseDirectImport(apiKey, ownerScopeRef) {
      return service.completeMuseDirectImport(apiKey, ownerScopeRef);
    },
    async completeMuseDeviceImport(enrollmentId, ownerScopeRef, maxAttempts) {
      return service.completeMuseDeviceImport(enrollmentId, ownerScopeRef, maxAttempts);
    },
    async importSeatBundle(input) {
      return service.importSeatBundle(input);
    },
    async exportSeatBundle(input) {
      return service.exportSeatBundle(input);
    },
    async cancel(enrollmentId) {
      return service.cancel(enrollmentId);
    },
    async listAccounts(input) {
      return service.listAccounts(input.ownerScope);
    },
    async removeAccount(accountId, input) {
      return service.removeAccount(accountId, input.ownerScope);
    },
    async acquire(input) {
      return service.acquire(input);
    },
    async release(acquisition) {
      return service.release(acquisition);
    },
    async runCustodianRefreshCycle() {
      return service.runCustodianRefreshCycle();
    },
    startCustodianLoop(intervalMs, onReport, onError) {
      return service.startCustodianLoop(intervalMs, onReport, onError);
    },
    stopCustodianLoop() {
      service.stopCustodianLoop();
    },
    getAdapter(providerId) {
      if (providerId === 'cloud-code') {
        return new CloudCodeProviderAdapter();
      }
      throw new Error(`Adapter for ${providerId} not available locally`);
    },
    createRoutePlanner(runtime, routeOptions = {}) {
      return new InMemoryRoutePlanner({
        ...routeOptions,
        directory: service.createRouteDirectory(runtime),
      });
    },
  };
}
