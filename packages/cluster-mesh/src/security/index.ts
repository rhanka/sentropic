import '../modules/topology-guard.js';

export type {
  ActionLimits,
  AdmissionResult,
  CountResult,
  NextSuspension,
  Permit,
  ProtectionUnavailable,
  PurgeResult,
  Reason,
  Refusal,
  SecurityAccount,
  SecuritySettings,
  SecurityState,
  SecurityStore,
  StoredStrike,
  Strike,
  StrikeRange,
  StrikeReport,
  SuspensionSettings,
  SuspensionSnapshot,
  UsedUp,
} from './contract.js';
export { resolveSecuritySettings, SecuritySettingsError, type ActionRules, type NumberRule } from './settings.js';
export { suspensionOf, type Suspension, type SuspensionStep } from './suspension.js';
export { createSecurity, SecurityUnavailableError, type Security, type SecurityOptions } from './security.js';
export { createMemorySecurityStore, type MemorySecurityStoreOptions } from './memory.js';
export { createPostgresSecurityStore, type SecurityPgExecutor, type SecurityPostgresOptions } from './postgres.js';
export { refusalMessage, type RefusalMessageOptions } from './messages.js';
export { matchSecretRule } from '../shared/secret-text.js';
